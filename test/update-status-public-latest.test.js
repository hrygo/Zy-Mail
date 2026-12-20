import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";

import { updateStatusRoutes } from "../src/adapters/sidecar/routes/update-status.js";

function createTestApp(routeOptions) {
  const app = Fastify();
  app.register(updateStatusRoutes, {
    sessionService: {
      validateHost: () => ({ ok: true }),
      authenticate: () => ({ ok: true }),
    },
    paths: { data: "/tmp/nonexistent-zymail-test-data" },
    readConfig: () => ({ enabled: false, channel: null }),
    readInstallation: () => ({
      activeIdentity: { version: "2.0.3", build_id: "sha256:" + "a".repeat(32) },
      canCheck: true,
    }),
    ...routeOptions,
  });
  return app;
}

test("GET /api/update/status attaches verified public_release when managed channel is disabled", async (t) => {
  const app = createTestApp({
    checkPublicRelease: async ({ currentVersion }) => ({
      schema: "zymail-release-latest-v1",
      source: "github-release-latest",
      status: "available",
      current_version: currentVersion,
      target_version: "2.1.0",
      tag: "v2.1.0",
      release_url: "https://github.com/hrygo/Zy-Mail/releases/tag/v2.1.0",
      installer_asset: {
        name: "Zy-Mail-aarch64.dmg",
        bytes: 1024,
        sha256: "b".repeat(64),
        download_url: "https://github.com/hrygo/Zy-Mail/releases/download/v2.1.0/Zy-Mail-aarch64.dmg",
      },
    }),
  });
  t.after(() => app.close());

  const res = await app.inject({
    method: "GET",
    url: "/api/update/status",
    headers: { host: "127.0.0.1:43123" },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.status, "not_configured");
  assert.equal(body.candidate, null);
  assert.equal(body.public_release?.target_version, "2.1.0");
  assert.equal(body.public_release_error, null);
});

test("POST /api/update/check records public_release_error without breaking not_configured", async (t) => {
  const app = createTestApp({
    checkPublicRelease: async () => {
      throw Object.assign(new Error("timeout"), { code: "UPDATE_REGISTRY_TIMEOUT" });
    },
  });
  t.after(() => app.close());

  const res = await app.inject({
    method: "POST",
    url: "/api/update/check",
    headers: { host: "127.0.0.1:43123", "x-zymail-ui": "1" },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.status, "not_configured");
  assert.equal(body.public_release, null);
  assert.equal(body.public_release_error?.code, "UPDATE_REGISTRY_TIMEOUT");
});

test("GET /api/update/status skips public_release fallback when managed channel is enabled", async (t) => {
  let called = 0;
  const app = createTestApp({
    readConfig: () => ({ enabled: true, channel: "production" }),
    checkPublicRelease: async () => {
      called += 1;
      return null;
    },
  });
  t.after(() => app.close());

  const res = await app.inject({
    method: "GET",
    url: "/api/update/status",
    headers: { host: "127.0.0.1:43123" },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(called, 0);
  assert.equal(res.json().public_release, undefined);
});
