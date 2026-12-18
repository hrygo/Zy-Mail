import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { createUpdateRegistry } from "../src/update/registry.js";

const config = {
  registryUrl: "https://registry.example.invalid/npm/",
  indexTag: "pilot",
  channel: "production",
  credential: { service: "test-service", account: "test-account" },
};
const index = "@zymail-release/index";
const version = "1.18.23";
const tarball = `${config.registryUrl}zymail/-/zymail-${version}.tgz`;
const archive = gzipSync("archive fixture");
const digest = createHash("sha256").update(archive).digest("hex");

function response(statusCode, headers, ...chunks) {
  return Object.assign(Readable.from(chunks, { objectMode: false }), { statusCode, headers });
}

function packument(name, tarballUrl, changes = {}) {
  return response(200, {}, Buffer.from(JSON.stringify({
    name,
    "dist-tags": { pilot: version, latest: "9.0.0" },
    versions: { [version]: { name, version, dist: { tarball: tarballUrl } } },
    ...changes,
  })));
}

function registry(request, options = {}) {
  return createUpdateRegistry({ config, getCredential: () => "test-bearer", request, ...options });
}

async function downloadFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "zymail-update-registry-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const destination = join(directory, "verified.tgz");
  return {
    directory,
    destination,
    args: { name: "zymail", version, destination, maxBytes: 4096, expectedBytes: archive.length, sha256: digest },
  };
}

test("resolves the approved index tag and scopes credential access to that request", async () => {
  const requests = [];
  const credentials = [];
  const client = registry(async (url, options) => {
    requests.push([url.pathname, options.headers.authorization, options.headers["cache-control"]]);
    return packument(index);
  }, { getCredential: async (key) => { credentials.push(key); return "test-bearer"; } });

  assert.equal(await client.resolveIndexVersion(), version);
  assert.deepEqual(credentials, [config.credential]);
  assert.deepEqual(requests, [["/npm/@zymail-release%2findex", "Bearer test-bearer", "no-cache"]]);
});

test("accepts a managed Basic credential for the configured account over registry HTTPS", async (t) => {
  const { destination } = await downloadFixture(t);
  const credential = "test-account:example password:测试";
  const requests = [];
  const client = registry(async (url, { headers }) => {
    requests.push([url.href, headers.authorization]);
    if (requests.length === 1) return packument(index, tarball);
    if (requests.length === 2) return response(302, { location: "https://other.example.invalid/npm/file.tgz" });
    assert.fail("a redirect must not pass credentials to another registry");
  }, { getCredential: () => credential });

  await assert.rejects(client.downloadIndex({ destination, maxBytes: 4096 }), {
    code: "UPDATE_REGISTRY_INVALID_URL",
  });
  const authorization = "Basic " + Buffer.from(credential, "utf8").toString("base64");
  assert.deepEqual(requests, [
    [`${config.registryUrl}@zymail-release%2findex`, authorization],
    [tarball, authorization],
  ]);
});

test("rejects malformed managed Basic credentials before contacting the registry", async () => {
  for (const credential of ["another-account:example-password", "test-account:", "test-account:example\r\nvalue"]) {
    const client = registry(async () => assert.fail("network before credential validation"), {
      getCredential: () => credential,
    });
    await assert.rejects(client.resolveIndexVersion(), { code: "UPDATE_REGISTRY_AUTH_REQUIRED" });
  }
});

test("streams the exact package version and follows an approved same-prefix tarball redirect", async (t) => {
  const { directory, destination, args } = await downloadFixture(t);
  const outgoing = [];
  const client = registry(async (url, { headers }) => {
    outgoing.push([url.href, headers.authorization]);
    if (url.pathname === "/npm/zymail") return packument("zymail", tarball);
    if (url.href === tarball) return response(302, { location: "/npm/media/verified.tgz" });
    return response(200, { "content-length": String(archive.length) }, archive.subarray(0, 1), archive.subarray(1));
  });

  assert.deepEqual(await client.downloadPackage(args), { path: destination, bytes: archive.length, sha256: digest });
  assert.deepEqual(await readFile(destination), archive);
  assert.deepEqual(await readdir(directory), ["verified.tgz"]);
  assert.deepEqual(outgoing, [
    [`${config.registryUrl}zymail`, "Bearer test-bearer"],
    [tarball, "Bearer test-bearer"],
    [`${config.registryUrl}media/verified.tgz`, "Bearer test-bearer"],
  ]);
});

test("reports streamed archive bytes with the signed total even without a content length", async (t) => {
  const { args } = await downloadFixture(t);
  const progress = [];
  let elapsed = 0;
  let reportedBeforeEnd;
  t.mock.method(performance, "now", () => elapsed);
  const client = registry(async (url) => {
    if (url.href !== tarball) return packument("zymail", tarball);
    const body = Readable.from((async function* () {
      elapsed = 1000;
      yield archive.subarray(0, 3);
      await nextTurn();
      reportedBeforeEnd = progress.at(-1)?.receivedBytes;
      yield archive.subarray(3, 8);
      yield archive.subarray(8);
    })(), { objectMode: false });
    return Object.assign(body, { statusCode: 200, headers: {} });
  });

  await client.downloadPackage({ ...args, onProgress: (event) => progress.push(event) });
  assert.equal(reportedBeforeEnd, 3);
  assert.deepEqual(progress, [0, 3, archive.length].map((receivedBytes) => ({
    receivedBytes, totalBytes: archive.length,
  })));
});

test("reports index archive bytes with or without a declared length", async (t) => {
  const { destination } = await downloadFixture(t);
  for (const totalBytes of [archive.length, undefined]) {
    const progress = [];
    const headers = totalBytes === undefined ? {} : { "content-length": String(totalBytes) };
    const client = registry(async (url) => url.href === tarball
      ? response(200, headers, archive) : packument(index, tarball));

    assert.equal(await client.downloadIndex({ destination, maxBytes: 4096, onProgress: (event) => progress.push(event) }), version);
    const total = totalBytes === undefined ? {} : { totalBytes };
    assert.deepEqual(progress, [{ receivedBytes: 0, ...total }, { receivedBytes: archive.length, ...total }]);
  }
});

test("blocks redirects outside the approved HTTPS origin and registry path before sending another request", async () => {
  for (const location of [
    "https://other.example.invalid/npm/index",
    "https://registry.example.invalid:444/npm/index",
    "http://registry.example.invalid/npm/index",
    "https://registry.example.invalid/npm-alternate/index",
    "/npm/%2e%2e/elsewhere",
    "/npm/safe%2f..%2f..%2felsewhere",
    "/npm/%252e%252e/elsewhere",
    "/npm/a%5c..%5c..%5celsewhere",
    "/npm/destination?embedded=content",
  ]) {
    let requests = 0;
    const client = registry(async () => {
      requests += 1;
      return response(302, { location });
    });

    await assert.rejects(client.resolveIndexVersion(), { code: "UPDATE_REGISTRY_INVALID_URL" });
    assert.equal(requests, 1, location);
  }
});

test("rejects an unapproved tarball URL and an incorrect exact-version identity", async (t) => {
  const { directory, args } = await downloadFixture(t);
  for (const [code, fixture] of [
    ["UPDATE_REGISTRY_INVALID_URL", () => packument("zymail", "https://registry.example.invalid/npm-neighbor/tarball.tgz")],
    ["UPDATE_REGISTRY_INVALID_METADATA", () => packument("zymail", tarball, {
      versions: { [version]: { name: "@zymail-release/install-windows", version, dist: { tarball } } },
    })],
  ]) {
    let requests = 0;
    const client = registry(async () => { requests += 1; return fixture(); });
    await assert.rejects(client.downloadPackage(args), { code });
    assert.equal(requests, 1);
    assert.deepEqual(await readdir(directory), []);
  }
});

test("preserves a previous file and removes partial state on digest or size failure", async (t) => {
  const { directory, destination, args } = await downloadFixture(t);
  await writeFile(destination, "previous verified download");
  for (const [options, headers, body, code] of [
    [{ sha256: "0".repeat(64) }, {}, archive, "UPDATE_REGISTRY_DIGEST_MISMATCH"],
    [{}, {}, archive.subarray(0, -1), "UPDATE_REGISTRY_SIZE_MISMATCH"],
    [{ maxBytes: archive.length }, { "content-length": String(archive.length + 1) }, archive, "UPDATE_REGISTRY_TOO_LARGE"],
    [{ maxBytes: archive.length }, {}, Buffer.concat([archive, Buffer.alloc(1)]), "UPDATE_REGISTRY_TOO_LARGE"],
  ]) {
    const client = registry(async (url) => url.href === tarball
      ? response(200, headers, body) : packument("zymail", tarball));
    const progress = [];
    await assert.rejects(client.downloadPackage({ ...args, ...options, onProgress: (event) => progress.push(event) }), {
      code,
    });
    assert.ok(progress.every(({ receivedBytes }) => receivedBytes < archive.length));
    assert.equal(await readFile(destination, "utf8"), "previous verified download");
    assert.deepEqual(await readdir(directory), ["verified.tgz"]);
  }
});

test("rejects HTTP errors, missing tags, large packuments and unverified application requests", async (t) => {
  const { args } = await downloadFixture(t);
  for (const [status, code] of [
    [401, "UPDATE_REGISTRY_AUTH_REQUIRED"],
    [403, "UPDATE_REGISTRY_AUTH_REQUIRED"],
    [404, "UPDATE_REGISTRY_NOT_FOUND"],
    [503, "UPDATE_REGISTRY_UNAVAILABLE"],
    [206, "UPDATE_REGISTRY_HTTP_ERROR"],
  ]) {
    const client = registry(async () => response(status, {}, Buffer.from("private response")));
    await assert.rejects(client.resolveIndexVersion(), (error) => error.code === code
      && error.statusCode === status && !error.message.includes("private response"));
  }

  const missingTag = registry(async () => packument(index, undefined, { "dist-tags": { latest: version } }));
  await assert.rejects(missingTag.resolveIndexVersion(), { code: "UPDATE_REGISTRY_NOT_FOUND" });
  const unpublished = registry(async () => packument(index, undefined, { time: { unpublished: { time: "2026-11-19" } } }));
  await assert.rejects(unpublished.resolveIndexVersion(), { code: "UPDATE_REGISTRY_NOT_FOUND" });
  const tooBig = registry(async () => response(200, {}, Buffer.alloc(8 * 1024 * 1024 + 1)));
  await assert.rejects(tooBig.resolveIndexVersion(), { code: "UPDATE_REGISTRY_TOO_LARGE" });

  const noRequest = registry(async () => assert.fail("no request should be sent for an unapproved pin"));
  await assert.rejects(noRequest.downloadPackage({ ...args, version: "latest" }), { code: "UPDATE_REGISTRY_INVALID_INPUT" });
  await assert.rejects(noRequest.downloadPackage({ ...args, version: "9007199254740992.0.0" }), {
    code: "UPDATE_REGISTRY_INVALID_INPUT",
  });
  await assert.rejects(noRequest.downloadPackage({ ...args, name: "unapproved-package" }), { code: "UPDATE_REGISTRY_INVALID_INPUT" });
  await assert.rejects(noRequest.downloadPackage({ ...args, sha256: undefined }), { code: "UPDATE_REGISTRY_INVALID_INPUT" });
});

test("redacts thrown transport and credential errors and skips work when already aborted", async () => {
  const privateError = new Error("test-bearer https://registry.example.invalid/secret");
  const offline = registry(async () => { throw privateError; });
  const missing = registry(async () => assert.fail("network before credential validation"), {
    getCredential: async () => { throw privateError; },
  });

  for (const [client, code] of [[offline, "UPDATE_REGISTRY_NETWORK"], [missing, "UPDATE_REGISTRY_AUTH_REQUIRED"]]) {
    await assert.rejects(client.resolveIndexVersion(), (error) => error.code === code
      && !error.cause && !error.message.includes("test-bearer") && !error.message.includes("example.invalid"));
  }
  await assert.rejects(missing.resolveIndexVersion({ signal: AbortSignal.abort(privateError) }), { code: "UPDATE_REGISTRY_ABORTED" });
});

test("limits redirect chains and rejects compressed HTTP metadata or malformed UTF-8", async () => {
  let requests = 0;
  const loop = registry(async () => {
    requests += 1;
    return response(307, { location: "/npm/@zymail-release%2findex" });
  });
  await assert.rejects(loop.resolveIndexVersion(), { code: "UPDATE_REGISTRY_REDIRECT_LIMIT" });
  assert.equal(requests, 4);

  const compressed = registry(async () => response(200, { "content-encoding": "gzip" }, archive));
  await assert.rejects(compressed.resolveIndexVersion(), { code: "UPDATE_REGISTRY_INVALID_ENCODING" });
  const invalidUtf8 = registry(async () => response(200, {}, Buffer.from([0xff])));
  await assert.rejects(invalidUtf8.resolveIndexVersion(), { code: "UPDATE_REGISTRY_INVALID_METADATA" });
});

test("cancels an active download and removes its staging data", async (t) => {
  const { directory, args } = await downloadFixture(t);
  const controller = new AbortController();
  const client = registry(async (url) => {
    if (url.href !== tarball) return packument("zymail", tarball);
    const body = Readable.from((async function* () {
      yield archive.subarray(0, 3);
      controller.abort(new Error("private caller reason"));
    })(), { objectMode: false });
    return Object.assign(body, { statusCode: 200, headers: {} });
  });
  await assert.rejects(client.downloadPackage({ ...args, signal: controller.signal }), { code: "UPDATE_REGISTRY_ABORTED" });
  assert.deepEqual(await readdir(directory), []);
});

test("uses the configured HTTP proxy with no registry bearer on its CONNECT request", async (t) => {
  const proxy = createServer();
  t.after(() => proxy.close());
  const connects = [];
  proxy.on("connect", (req, socket) => {
    connects.push([req.url, req.headers.authorization, req.headers["proxy-authorization"]]);
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");

  const client = createUpdateRegistry({
    config: { ...config, proxy: `http://127.0.0.1:${proxy.address().port}/` },
    getCredential: () => "test-bearer",
  });
  await assert.rejects(client.resolveIndexVersion(), { code: "UPDATE_REGISTRY_PROXY_ERROR", statusCode: 407 });
  assert.deepEqual(connects, [["registry.example.invalid:443", undefined, undefined]]);
});
