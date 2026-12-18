import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createDatabase } from "../src/db/driver.js";
import { buildWebuiServer, startWebui } from "../src/webui/server.js";
import { createObjectStore } from "../src/workspace/object-store.js";
import { newPublicId } from "../src/workspace/ids.js";
import { createSchemaV2 } from "../src/db/schema-v2.js";
import { createResourceService } from "../src/knowledge/resources.js";

const HOST = "127.0.0.1:12345";

async function createFixtureDist() {
  const distDir = await mkdtemp(join(tmpdir(), "zy-mail-webui-"));
  await mkdir(distDir, { recursive: true });
  await writeFile(join(distDir, "index.html"), "<!doctype html><title>ZyMail</title>");
  return distDir;
}

async function buildIsolatedServer(t, options = {}) {
  const db = createDatabase(":memory:");
  const app = await buildWebuiServer({ ...options, db });
  t.after(async () => {
    await app.close();
    db.close();
  });
  return app;
}

async function sessionCookie(app) {
  const page = await app.inject({ method: "GET", url: "/", headers: { host: HOST } });
  const nonce = page.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(nonce);
  const response = await app.inject({
    method: "POST",
    url: "/api/local-session/bootstrap",
    headers: { host: HOST, "content-type": "application/json", "x-zymail-ui": "1", "sec-fetch-site": "same-origin" },
    payload: { nonce },
  });
  assert.equal(response.statusCode, 200);
  return response.headers["set-cookie"].split(";", 1)[0];
}

function directHeaders(cookie) {
  return {
    host: HOST,
    cookie,
    "content-type": "application/json",
    "x-zymail-ui": "1",
    "sec-fetch-site": "same-origin",
    origin: `http://${HOST}`,
  };
}

function seedV2Email(db, apiMid, textBody) {
  db.prepare(`
    INSERT INTO emails
      (id, api_mid, subject, from_addr, to_addr, cc_addr, date, text_body,
       html_body, to_list, cc_list, direction, local_read_override)
    VALUES (1, ?, ?, ?, ?, '', ?, ?, NULL, '[]', '[]', 'inbound', 0)
  `).run(apiMid, "Runtime snapshot subject", "sender@example.test", "me@example.test",
    "2026-10-05T09:00:00+08:00", textBody);
}

const SCOPE = "personal";

// The V1 workspace graph is constructed eagerly and reaches for V1 tables that
// a V2 schema does not have. These cases are about the V2 knowledge routes, so
// they stub the one seam whose absence triggers that construction rather than
// standing up a V1 database to satisfy code they never call. Wiring the server
// onto V2 outright is later work; until then this is where the line is drawn.
const V1_GRAPH_NOT_UNDER_TEST = { capture: async () => { throw new Error("V1 snapshot service is not under test"); } };

function knowledgeWritePayload(apiMid, namespace, text) {
  return {
    commands: [{
      request_id: newPublicId("req"),
      scope_id: SCOPE,
      action: "create",
      title: "Runtime snapshot analysis",
      claim: text,
      document: {
        schema_version: 1,
        blocks: [{ id: "bk_1", kind: "paragraph", text, citation_ids: ["ct_1"] }],
      },
      citations: [{
        id: "ct_1",
        excerpt: "The rule a human approved.",
        source_ref: { source_kind: "email", locator: { account_key: namespace, api_mid: apiMid } },
      }],
      kind: "rule",
      sensitivity: "normal",
      capture_context: { mode: "human" },
    }],
  };
}

async function writeCitingEmail(app, cookie, db, apiMid, namespace, text) {
  const response = await app.inject({
    method: "POST",
    url: "/api/knowledge/write",
    headers: directHeaders(cookie),
    payload: knowledgeWritePayload(apiMid, namespace, text),
  });
  assert.equal(response.statusCode, 200, response.body);
  const result = response.json().results[0];
  assert.equal(result.outcome, "created", JSON.stringify(result.error));
  const [citation] = JSON.parse(db.prepare(
    `SELECT r.citations_json FROM knowledge_entries AS e
       JOIN knowledge_revisions AS r ON r.revision_id = e.current_revision_id
      WHERE e.entry_id = ?`,
  ).get(result.entry_id).citations_json);
  return {
    entryId: result.entry_id,
    source: db.prepare(
      "SELECT verification, resource_id FROM knowledge_sources WHERE source_version_id = ?",
    ).get(citation.source_version_id),
  };
}

test("the assembled server captures a cited email without leaking it back", async (t) => {
  // The Direct Analysis route this replaces answered with the entry it had just
  // written, sources included, so the non-leak guarantee had to be asserted
  // against that response. `POST /api/knowledge/write` answers with a receipt
  // and `knowledge_read` returns citations through a schema closed to
  // `id`/`excerpt`/`selector`/`source_version_id`, so the guarantee now has to
  // be asserted against what actually comes back out.
  const root = await mkdtemp(join(tmpdir(), "zy-mail-webui-v2-capture-"));
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  const objectStore = createObjectStore({ root: join(root, "objects"), tmpRoot: join(root, "tmp") });
  const apiMid = "runtime-v2-email";
  const privateBody = "runtime-default-secret-mail-body";
  seedV2Email(db, apiMid, privateBody);
  const app = await buildWebuiServer({
    distDir: await createFixtureDist(),
    db,
    workspaceObjectStore: objectStore,
    workspaceSourceSnapshotService: V1_GRAPH_NOT_UNDER_TEST,
    accountNamespace: "acct-runtime",
    localSessionHosts: [HOST],
  });
  t.after(async () => {
    await app.close();
    db.close();
  });
  const cookie = await sessionCookie(app);

  const { entryId, source } = await writeCitingEmail(
    app, cookie, db, apiMid, "acct-runtime", "The external agent analysis.",
  );
  assert.equal(source.verification, "captured");
  assert.ok(source.resource_id, "a captured source must name the resource holding the bytes");

  const read = await app.inject({
    method: "POST",
    url: "/api/knowledge/read",
    headers: directHeaders(cookie),
    payload: { scope_id: SCOPE, items: [{ entry_id: entryId, view: "document" }] },
  });
  assert.equal(read.statusCode, 200, read.body);
  const returned = JSON.stringify(read.json());
  for (const forbidden of [privateBody, "object_key", "objects/", source.resource_id]) {
    assert.equal(returned.includes(forbidden), false, `knowledge_read leaked ${forbidden}`);
  }
});

test("an explicitly injected resource service is the one the write route uses", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zy-mail-webui-injected-resource-"));
  const db = createDatabase(":memory:");
  createSchemaV2(db, { appVersion: "test" });
  const objectStore = createObjectStore({ root: join(root, "objects"), tmpRoot: join(root, "tmp") });
  const resourceRoot = join(root, "injected-files");
  const attachmentRoot = join(root, "unreadable-attachment-root");
  const apiMid = "runtime-injected-email";
  seedV2Email(db, apiMid, "injected snapshot source");
  let registerCalls = 0;
  const defaultResources = createResourceService({ db, objects: objectStore, root: resourceRoot });
  const resourceService = {
    ...defaultResources,
    async registerObject(...args) {
      registerCalls += 1;
      return defaultResources.registerObject(...args);
    },
  };
  const app = await buildWebuiServer({
    distDir: await createFixtureDist(),
    db,
    workspaceObjectStore: objectStore,
    workspaceResourceService: resourceService,
    workspaceSourceSnapshotService: V1_GRAPH_NOT_UNDER_TEST,
    accountNamespace: "acct-injected",
    attachmentRoot,
    attachmentRoots: [attachmentRoot],
    localSessionHosts: [HOST],
  });
  t.after(async () => {
    await app.close();
    db.close();
  });
  const cookie = await sessionCookie(app);

  const { source } = await writeCitingEmail(
    app, cookie, db, apiMid, "acct-injected", "The injected resource service was used.",
  );
  assert.equal(registerCalls, 1, "the injected resource service must be the one that stored the bytes");
  assert.equal(source.verification, "captured");
  // The captured email landed under the injected root, and the attachment root
  // this test made unreadable was never walked to get there.
  await assert.rejects(() => stat(attachmentRoot), { code: "ENOENT" });
  const stored = db.prepare("SELECT storage_class FROM workspace_resources WHERE resource_id = ?").get(source.resource_id);
  assert.equal(stored.storage_class, "object");
});

test("health reports the local service", async (t) => {
  const app = await buildIsolatedServer(t, { distDir: await createFixtureDist() });

  const response = await app.inject({ method: "GET", url: "/api/health" });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { status: "ok", service: "zy-mail-webui", dataVersion: 0, sync: {} });
});

test("API namespace root paths return JSON 404s", async (t) => {
  const app = await buildIsolatedServer(t, { distDir: await createFixtureDist() });

  for (const url of ["/api", "/api?source=webui"]) {
    const response = await app.inject({ method: "GET", url });
    assert.equal(response.statusCode, 404);
    assert.deepEqual(response.json(), { code: "NOT_FOUND", message: "API route not found" });
  }
});

test("bootstrap page issues a one-time nonce and bootstrap returns only a session envelope", async (t) => {
  const app = await buildIsolatedServer(t, { distDir: await createFixtureDist() });
  const headers = { host: "127.0.0.1:12345" };

  const page = await app.inject({ method: "GET", url: "/", headers });
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers["cache-control"], "no-store");
  const nonce = page.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(nonce);

  const response = await app.inject({
    method: "POST",
    url: "/api/local-session/bootstrap",
    headers: { ...headers, "content-type": "application/json", "x-zymail-ui": "1", "sec-fetch-site": "same-origin" },
    payload: { nonce },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(Object.keys(response.json()).sort(), ["authenticated", "expires_at", "request_id"]);
  assert.match(response.headers["set-cookie"], /^zymail_local_session=/);
  assert.equal("nonce" in response.json(), false);
});

test("strict host mode rejects non-loopback aliases and proxy-derived hosts", async (t) => {
  const app = await buildIsolatedServer(t, {
    distDir: await createFixtureDist(),
    strictHost: true,
    localSessionHosts: ["127.0.0.1:12345"],
  });

  for (const host of ["localhost:12345", "127.0.0.1.:12345", "127.0.0.1:12345, evil.invalid"]) {
    const response = await app.inject({ method: "GET", url: "/api/health", headers: { host } });
    assert.equal(response.statusCode, 403, host);
    assert.equal(response.json().code, "INVALID_HOST");
  }
});

test("strict host mode allows loopback read APIs without LocalSession but protects mutations", async (t) => {
  const app = await buildIsolatedServer(t, {
    distDir: await createFixtureDist(),
    strictHost: true,
    localSessionHosts: ["127.0.0.1:12345"],
  });
  const headers = { host: "127.0.0.1:12345" };

  const legacy = await app.inject({ method: "GET", url: "/api/files/roots", headers });
  assert.equal(legacy.statusCode, 200);

  const imageProxy = await app.inject({
    method: "GET",
    url: `/api/proxy/image?url=${encodeURIComponent("/coremail/image?func=other")}`,
    headers,
  });
  assert.equal(imageProxy.statusCode, 404);
  assert.equal(imageProxy.json().code, "IMAGE_NOT_AVAILABLE");

  const mutation = await app.inject({ method: "POST", url: "/api/jobs", headers, payload: {} });
  assert.equal(mutation.statusCode, 401);
  assert.equal(mutation.json().code, "LOCAL_SESSION_REQUIRED");

  const health = await app.inject({ method: "GET", url: "/api/health", headers });
  assert.equal(health.statusCode, 200);

  const page = await app.inject({ method: "GET", url: "/", headers });
  const nonce = page.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(nonce);
  const bootstrap = await app.inject({
    method: "POST",
    url: "/api/local-session/bootstrap",
    headers: { ...headers, "content-type": "application/json", "x-zymail-ui": "1", "sec-fetch-site": "same-origin" },
    payload: { nonce },
  });
  assert.equal(bootstrap.statusCode, 200);

  const authenticated = await app.inject({
    method: "GET",
    url: "/api/files/roots",
    headers: { ...headers, cookie: bootstrap.headers["set-cookie"].split(";", 1)[0] },
  });
  assert.equal(authenticated.statusCode, 200);
});

test("startWebui always listens on 127.0.0.1", async (t) => {
  const serverFactory = async () => {
    const db = createDatabase(":memory:");
    const app = await buildWebuiServer({ distDir: await createFixtureDist(), db });
    app.addHook("onClose", async () => db.close());
    const listen = app.listen.bind(app);
    app.listen = async (options) => {
      serverFactory.listenOptions = options;
      return listen(options);
    };
    return app;
  };

  const app = await startWebui({ port: 0, openBrowser: false, serverFactory });
  t.after(() => app.close());

  assert.equal(serverFactory.listenOptions.host, "127.0.0.1");
  assert.equal(serverFactory.listenOptions.port, 0);
});

test("hashed static assets return immutable cache headers and index.html issues fresh nonces", async (t) => {
  const distDir = await createFixtureDist();
  await mkdir(join(distDir, "assets"), { recursive: true });
  await writeFile(join(distDir, "assets", "app-abc123.js"), "console.log(1);\n");
  const app = await buildIsolatedServer(t, { distDir });
  t.after(() => rm(distDir, { recursive: true, force: true }));

  const asset = await app.inject({ method: "GET", url: "/assets/app-abc123.js", headers: { host: HOST } });
  assert.equal(asset.statusCode, 200);
  assert.equal(asset.headers["cache-control"], "public, max-age=31536000, immutable");

  const p1 = await app.inject({ method: "GET", url: "/", headers: { host: HOST } });
  const p2 = await app.inject({ method: "GET", url: "/", headers: { host: HOST } });
  assert.equal(p1.headers["cache-control"], "no-store");
  assert.equal(p2.headers["cache-control"], "no-store");
  const n1 = p1.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  const n2 = p2.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(n1 && n2 && n1 !== n2);
});

test("large JavaScript and CSS assets use gzip with correct validators, HEAD, and Range", async (t) => {
  const distDir = await createFixtureDist();
  const assets = {
    "app-abc123.js": `export const example = "${"测试 ".repeat(600)}";\n`,
    "app-abc123.css": `/* ${"fixture ".repeat(600)} */\nbody { display: block; }\n`,
  };
  await mkdir(join(distDir, "assets"));
  for (const [name, body] of Object.entries(assets)) await writeFile(join(distDir, "assets", name), body);
  const app = await buildIsolatedServer(t, { distDir });
  t.after(() => rm(distDir, { recursive: true, force: true }));

  for (const [name, body] of Object.entries(assets)) {
    const original = Buffer.from(body, "utf8");
    const url = `/assets/${name}`;
    const request = (headers, method = "GET") => app.inject({ method, url, headers: { host: HOST, ...headers } });
    const gzip = { "accept-encoding": "gzip" };
    const compressed = await request(gzip);
    assert.equal(compressed.statusCode, 200, name);
    assert.equal(compressed.headers["content-encoding"], "gzip");
    assert.equal(compressed.headers["content-length"], undefined);
    assert.equal(compressed.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.equal(compressed.headers.vary, "Accept-Encoding");
    assert.deepEqual(gunzipSync(compressed.rawPayload), original);

    const uncompressed = await request({ "accept-encoding": "gzip;q=0" });
    assert.equal(uncompressed.statusCode, 200);
    assert.equal(uncompressed.headers["content-encoding"], undefined);
    assert.equal(Number(uncompressed.headers["content-length"]), original.byteLength);
    assert.equal(uncompressed.headers.vary, "Accept-Encoding");
    assert.deepEqual(uncompressed.rawPayload, original);
    assert.match(compressed.headers.etag, /^W\//);
    assert.equal(compressed.headers.etag, uncompressed.headers.etag);

    for (const headers of [gzip, { "accept-encoding": "identity" }]) {
      const conditional = await request({ ...headers, "if-none-match": compressed.headers.etag });
      assert.equal(conditional.statusCode, 304);
      assert.equal(conditional.headers.etag, compressed.headers.etag);
      assert.equal(conditional.headers.vary, "Accept-Encoding");
      assert.equal(conditional.rawPayload.length, 0);
    }

    const head = await request(gzip, "HEAD");
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers["content-encoding"], "gzip");
    assert.equal(head.headers["content-length"], undefined);
    assert.equal(head.headers.etag, compressed.headers.etag);
    assert.equal(head.rawPayload.length, 0);
    const identityHead = await request({ "accept-encoding": "identity" }, "HEAD");
    assert.equal(Number(identityHead.headers["content-length"]), original.byteLength);
    assert.equal(identityHead.rawPayload.length, 0);

    const range = await request({ ...gzip, range: "bytes=0-1499" });
    assert.equal(range.statusCode, 206);
    assert.equal(range.headers["content-range"], `bytes 0-1499/${original.byteLength}`);
    assert.equal(Number(range.headers["content-length"]), 1500);
    assert.equal(range.headers["content-encoding"], undefined);
    assert.deepEqual(range.rawPayload, original.subarray(0, 1500));
  }
});

test("large responses negotiate gzip and preserve Vary for both encodings", async (t) => {
  const distDir = await createFixtureDist();
  const app = await buildIsolatedServer(t, { distDir });
  t.after(() => rm(distDir, { recursive: true, force: true }));
  const payload = { items: Array.from({ length: 80 }, (_, i) => ({ id: i, text: "payload-row-" + i })) };
  app.get("/api/test-large-json", (request, reply) => reply
    .header("Vary", request.query.vary ?? "Origin")
    .send(payload));
  const request = (acceptEncoding, url = "/api/test-large-json") => app.inject({
    method: "GET",
    url,
    headers: { host: HOST, ...(acceptEncoding === undefined ? {} : { "accept-encoding": acceptEncoding }) },
  });
  for (const acceptEncoding of [undefined, "", "identity", "br, gzip;q=0", "*;q=1, gzip;q=0.000", "gzip;q=0.2, identity;q=1"]) {
    const response = await request(acceptEncoding);
    assert.equal(response.statusCode, 200, String(acceptEncoding));
    assert.equal(response.headers["content-encoding"], undefined, String(acceptEncoding));
    assert.equal(response.headers.vary, "Origin, Accept-Encoding");
    assert.deepEqual(response.json(), payload);
  }
  for (const acceptEncoding of ["gzip", "br, GZip; q=0.7", "*;q=0.5"]) {
    const response = await request(acceptEncoding);
    assert.equal(response.statusCode, 200, acceptEncoding);
    assert.equal(response.headers["content-encoding"], "gzip", acceptEncoding);
    assert.equal(response.headers.vary, "Origin, Accept-Encoding");
    assert.deepEqual(JSON.parse(gunzipSync(response.rawPayload).toString("utf8")), payload);
  }
  assert.equal((await request("gzip", "/api/test-large-json?vary=origin%2C%20accept-encoding")).headers.vary, "origin, accept-encoding");
  assert.equal((await request("gzip", "/api/test-large-json?vary=*")).headers.vary, "*");
});

test("event streams are sent without response compression", async (t) => {
  const distDir = await createFixtureDist();
  const app = await buildIsolatedServer(t, { distDir });
  t.after(() => rm(distDir, { recursive: true, force: true }));
  const payload = `data: ${"x".repeat(1024)}\n\n`;
  app.get("/api/test-event-stream", (_request, reply) => reply.type("text/event-stream").send(payload));
  const response = await app.inject({
    method: "GET",
    url: "/api/test-event-stream",
    headers: { host: HOST, "accept-encoding": "gzip" },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["content-encoding"], undefined);
  assert.equal(response.headers.vary, undefined);
  assert.equal(response.body, payload);
});
