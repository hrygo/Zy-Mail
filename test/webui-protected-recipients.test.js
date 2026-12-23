import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import { packPolicyPackage } from "../src/policy/package.js";
import { loadRecipientPolicy } from "../src/policy/recipient-policy.js";
import { buildWebuiServer } from "../src/webui/server.js";

const ORIGINAL_RECIPIENTS = ["first.protected@example.test", "second.protected@example.test"];

function createFixtureDist() {
  const distDir = mkdtempSync(join(tmpdir(), "zymail-webui-protected-dist-"));
  writeFileSync(join(distDir, "index.html"), "<!doctype html><title>ZyMail</title>");
  return distDir;
}

function mutationHeaders(overrides = {}) {
  return { "x-zymail-ui": "1", "content-type": "application/json", ...overrides };
}

/** Reads carry the UI header too: this endpoint returns the operator's real addresses. */
function readHeaders(overrides = {}) {
  return { "x-zymail-ui": "1", ...overrides };
}

/** Build and install a real private policy package so the routes run un-stubbed. */
async function seedPolicy(root) {
  const source = join(root, "source");
  mkdirSync(source, { recursive: true });
  // The pack guard refuses inputs that live inside the "source repository", so the
  // fixture keeps an empty stand-in repo root next to the staged source directory.
  const repositoryRoot = join(root, "repo");
  mkdirSync(repositoryRoot, { recursive: true });
  writeFileSync(join(source, "recipient-policy.json"), `${JSON.stringify({
    kind: "zymail-recipient-policy",
    schema_version: 1,
    policy_version: "1.0.0",
    match_mode: "exact_email",
    issued_at: "2026-01-01T00:00:00.000Z",
    protected_recipients: ORIGINAL_RECIPIENTS,
  }, null, 2)}\n`);
  writeFileSync(join(source, "product-profile.json"), `${JSON.stringify({
    kind: "zymail-product-profile",
    schema_version: 1,
    profile_id: "example",
    webmail_url: "https://mail.example.test",
    coremail_api_base: "https://mail.example.test",
    credential_service: "zymail.example",
    service_name: "zymail-webui",
  }, null, 2)}\n`);
  const archivePath = join(root, "zymail-private-policy-1.0.0.zip");
  await packPolicyPackage({ inputDir: source, outputPath: archivePath, repositoryRoot });
  const { installPolicyPackage } = await import("../src/policy/package.js");
  await installPolicyPackage({ packagePath: archivePath, policyRoot: root, policyPath: join(root, "recipient-policy.json") });
}

async function createContext(t) {
  const root = mkdtempSync(join(tmpdir(), "zymail-webui-protected-"));
  await seedPolicy(root);
  const db = createDatabase(":memory:");
  initSchema(db);
  const app = await buildWebuiServer({
    distDir: createFixtureDist(),
    db,
    backgroundSync: false,
    protectedRecipientPolicyPaths: {
      policyRoot: root,
      policyPath: join(root, "recipient-policy.json"),
      profilePath: join(root, "product-profile.json"),
    },
  });
  t.after(async () => {
    await app.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { app, root };
}

test("GET /api/protected-recipients returns the installed list without leaking paths", async (t) => {
  const { app, root } = await createContext(t);

  const response = await app.inject({ method: "GET", url: "/api/protected-recipients", headers: readHeaders() });

  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.available, true);
  assert.equal(body.status, "ready");
  assert.equal(body.policy_version, "1.0.0");
  assert.equal(body.profile_present, true);
  assert.deepEqual(body.recipients, ORIGINAL_RECIPIENTS);
  assert.deepEqual(body.history, ["1.0.0"]);
  assert.equal(response.body.includes(root), false);
});

test("GET /api/protected-recipients is refused unless the WebUI page asks for it", async (t) => {
  const { app } = await createContext(t);

  const anonymous = await app.inject({ method: "GET", url: "/api/protected-recipients" });
  assert.equal(anonymous.statusCode, 403);
  assert.equal(anonymous.json().code, "FORBIDDEN");
  assert.equal(anonymous.body.includes("protected@example.test"), false);

  const crossSite = await app.inject({
    method: "GET",
    url: "/api/protected-recipients",
    headers: { "x-zymail-ui": "1", "sec-fetch-site": "cross-site" },
  });
  assert.equal(crossSite.statusCode, 403);

  const foreignOrigin = await app.inject({
    method: "GET",
    url: "/api/protected-recipients",
    headers: { "x-zymail-ui": "1", origin: "https://mail.example.test" },
  });
  assert.equal(foreignOrigin.statusCode, 403);
});

test("PUT /api/protected-recipients requires a same-origin JSON mutation", async (t) => {
  const { app } = await createContext(t);
  const payload = { policy_version: "1.0.0", recipients: ["first.protected@example.test"] };

  const noHeader = await app.inject({
    method: "PUT",
    url: "/api/protected-recipients",
    headers: { "content-type": "application/json" },
    payload,
  });
  assert.equal(noHeader.statusCode, 403);

  const wrongType = await app.inject({
    method: "PUT",
    url: "/api/protected-recipients",
    headers: { "x-zymail-ui": "1", "content-type": "text/plain" },
    payload: JSON.stringify(payload),
  });
  assert.equal(wrongType.statusCode, 403);
});

test("PUT /api/protected-recipients rejects malformed drafts before touching the policy", async (t) => {
  const { app, root } = await createContext(t);
  const before = readFileSync(join(root, "recipient-policy.json"), "utf8");

  for (const payload of [
    { recipients: ["first.protected@example.test"] },
    { policy_version: "1.0.0" },
    { policy_version: "not-a-version", recipients: [] },
    { policy_version: "1.0.0", recipients: "first.protected@example.test" },
    { policy_version: "1.0.0", recipients: [42] },
  ]) {
    const response = await app.inject({
      method: "PUT",
      url: "/api/protected-recipients",
      headers: mutationHeaders(),
      payload,
    });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
    assert.equal(response.json().code, "INVALID_PROTECTED_RECIPIENTS");
  }

  const invalidAddress = await app.inject({
    method: "PUT",
    url: "/api/protected-recipients",
    headers: mutationHeaders(),
    payload: { policy_version: "1.0.0", recipients: ["not-an-address"] },
  });
  assert.equal(invalidAddress.statusCode, 400);
  assert.equal(readFileSync(join(root, "recipient-policy.json"), "utf8"), before);
});

test("PUT /api/protected-recipients publishes a new version and takes effect for sending", async (t) => {
  const { app, root } = await createContext(t);

  const stale = await app.inject({
    method: "PUT",
    url: "/api/protected-recipients",
    headers: mutationHeaders(),
    payload: { policy_version: "0.9.0", recipients: [] },
  });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, "PROTECTED_RECIPIENTS_CONFLICT");

  const saved = await app.inject({
    method: "PUT",
    url: "/api/protected-recipients",
    headers: mutationHeaders(),
    payload: {
      policy_version: "1.0.0",
      recipients: [...ORIGINAL_RECIPIENTS, "New.Recipient@Example.TEST"],
    },
  });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().policy_version, "1.0.1");
  assert.deepEqual(saved.json().recipients, [...ORIGINAL_RECIPIENTS, "new.recipient@example.test"].sort());

  const reread = await app.inject({ method: "GET", url: "/api/protected-recipients", headers: readHeaders() });
  assert.equal(reread.json().policy_version, "1.0.1");
  assert.deepEqual(reread.json().history, ["1.0.1", "1.0.0"]);

  // The same list must drive the send-time protection check.
  const effective = loadRecipientPolicy({ policyPath: join(root, "recipient-policy.json") });
  assert.equal(effective.policy_version, "1.0.1");
  assert.equal(effective.recipients.has("new.recipient@example.test"), true);
  assert.equal(effective.recipients.has("first.protected@example.test"), true);
});

test("POST /api/protected-recipients/rollback restores an earlier version", async (t) => {
  const { app, root } = await createContext(t);

  await app.inject({
    method: "PUT",
    url: "/api/protected-recipients",
    headers: mutationHeaders(),
    payload: { policy_version: "1.0.0", recipients: ["only.remaining@example.test"] },
  });

  const unknown = await app.inject({
    method: "POST",
    url: "/api/protected-recipients/rollback",
    headers: mutationHeaders(),
    payload: { version: "9.9.9" },
  });
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.json().code, "PROTECTED_RECIPIENTS_VERSION_UNAVAILABLE");

  const restored = await app.inject({
    method: "POST",
    url: "/api/protected-recipients/rollback",
    headers: mutationHeaders(),
    payload: { version: "1.0.0" },
  });
  assert.equal(restored.statusCode, 200);
  assert.equal(restored.json().policy_version, "1.0.0");

  const reread = await app.inject({ method: "GET", url: "/api/protected-recipients", headers: readHeaders() });
  assert.deepEqual(reread.json().recipients, ORIGINAL_RECIPIENTS);
  assert.equal(loadRecipientPolicy({ policyPath: join(root, "recipient-policy.json") }).recipients.has("only.remaining@example.test"), false);
});

test("GET /api/protected-recipients reports an absent policy as unavailable", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-webui-protected-empty-"));
  const db = createDatabase(":memory:");
  initSchema(db);
  const app = await buildWebuiServer({
    distDir: createFixtureDist(),
    db,
    backgroundSync: false,
    protectedRecipientPolicyPaths: {
      policyRoot: root,
      policyPath: join(root, "recipient-policy.json"),
      profilePath: join(root, "product-profile.json"),
    },
  });
  t.after(async () => {
    await app.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const response = await app.inject({ method: "GET", url: "/api/protected-recipients", headers: readHeaders() });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().available, false);
  assert.deepEqual(response.json().recipients, []);
});

test("POST /api/protected-recipients/initialize creates a default empty policy when absent and refuses to overwrite existing or corrupted policies", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-webui-protected-init-"));
  const db = createDatabase(":memory:");
  initSchema(db);
  const app = await buildWebuiServer({
    distDir: createFixtureDist(),
    db,
    backgroundSync: false,
    protectedRecipientPolicyPaths: {
      policyRoot: root,
      policyPath: join(root, "recipient-policy.json"),
      profilePath: join(root, "product-profile.json"),
    },
  });
  t.after(async () => {
    await app.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  // 1. Initializes a valid empty 1.0.0 policy when absent.
  const initRes = await app.inject({
    method: "POST",
    url: "/api/protected-recipients/initialize",
    headers: mutationHeaders(),
    payload: {},
  });
  assert.equal(initRes.statusCode, 200);
  assert.equal(initRes.json().policy_version, "1.0.0");
  assert.deepEqual(initRes.json().recipients, []);

  const loaded = loadRecipientPolicy({ policyPath: join(root, "recipient-policy.json") });
  assert.equal(loaded.available, true);
  assert.equal(loaded.status, "ready");
  assert.equal(loaded.recipients.size, 0);

  // 2. Refuses to overwrite an already-installed policy.
  const secondRes = await app.inject({
    method: "POST",
    url: "/api/protected-recipients/initialize",
    headers: mutationHeaders(),
    payload: {},
  });
  assert.equal(secondRes.statusCode, 409);

  // 3. Refuses to overwrite a corrupted policy (fail-closed).
  const corrupted = "{not valid json";
  writeFileSync(join(root, "recipient-policy.json"), corrupted);
  const corruptRes = await app.inject({
    method: "POST",
    url: "/api/protected-recipients/initialize",
    headers: mutationHeaders(),
    payload: {},
  });
  assert.equal(corruptRes.statusCode, 409);
  assert.equal(readFileSync(join(root, "recipient-policy.json"), "utf8"), corrupted);
});
