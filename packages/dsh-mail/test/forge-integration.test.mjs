import assert from "node:assert/strict";
import test from "node:test";

import {
  FORGE_INTEGRATION,
  FORGE_INTEGRATION_PATH,
  FORGE_PROBE_PATH,
  createForgeProbe,
  createForgeRoutes,
  forgeIntegrationDocument,
} from "../src/forge.mjs";
import { validateContract } from "../../../src/contracts/index.js";

const NOW = () => new Date("2026-11-04T16:00:00Z");
const GUIDE = "http://127.0.0.1:12345/dsh-mail/install-guide";

function appStub(overrides = {}) {
  return {
    probe: async () => ({
      state: "running", installed: true, running: true, holder: "coremail-standalone",
      platform_supported: true, download_url: "https://github.com/hrygo/Zy-Mail/releases/latest",
      install_guide_url: GUIDE,
      attach: { origin: "http://127.0.0.1:5555", port: 5555 },
      token: "secret-token",
      ...overrides,
    }),
  };
}

test("FORGE_INTEGRATION is the exact external-native-and-plugin boundary", () => {
  assert.deepEqual(FORGE_INTEGRATION, {
    schema_version: 1,
    mode: "external-native-and-plugin",
    capabilities: { installGuide: true, dshMailPluginGuide: true, deepLinkNavigation: true, readonlyStatusProbe: true },
    restrictions: { embeddedRuntimeAllowed: false, directDatabaseAccessAllowed: false, credentialAccessAllowed: false, approvalGrantAllowed: false },
  });
  assert.equal(Object.isFrozen(FORGE_INTEGRATION), true);
  const validated = validateContract("forge-integration-v1", FORGE_INTEGRATION);
  assert.equal(validated.valid, true, JSON.stringify(validated.errors));
});

test("the probe boundary is schema-valid and readonly", async () => {
  const probe = createForgeProbe({ nativeApp: appStub(), plugin: { packageName: "dsh-coremail", version: "1.29.0" }, guideUrl: GUIDE, now: NOW });
  const value = await probe();
  assert.equal(value.schema_version, 1);
  assert.equal(value.observed_at, "2026-11-04T16:00:00.000Z");
  assert.equal(value.readonly, true);
  assert.deepEqual(value.integration, FORGE_INTEGRATION);
  assert.deepEqual(value.plugin, { id: "dsh-mail", package: "dsh-coremail", version: "1.29.0", installed: true });
  assert.deepEqual(value.native_app, {
    state: "running", installed: true, running: true, holder: "coremail-standalone",
    download_url: "https://github.com/hrygo/Zy-Mail/releases/latest", install_guide_url: GUIDE,
  });
  assert.deepEqual(value.deep_links, {
    open: "zy-mail://open",
    login: "zy-mail://auth/login",
    mail_template: "zy-mail://mail/{messageId}",
    draft_review_template: "zy-mail://draft/{draftId}/approve",
  });
  assert.equal(value.guides.install, GUIDE);
  assert.equal(value.guides.plugin_enable, "plugin_manager action=set_plugin target=include:dsh-mail enabled=true");
  assert.equal(value.guides.host_surface, "docs/specs/dsh-mail-host-surface.md");

  const serialized = JSON.stringify(value);
  assert.equal(serialized.includes("secret-token"), false);
  assert.equal(serialized.includes("5555"), false);
  assert.equal(serialized.includes('"attach"'), false);
  assert.equal(serialized.includes("/tmp/"), false);
});

test("the probe degrades to unknown without throwing when the native probe fails", async () => {
  const probe = createForgeProbe({ nativeApp: { probe: async () => { throw new Error("boom"); } }, guideUrl: GUIDE, now: NOW });
  const value = await probe();
  assert.equal(value.native_app.state, "unknown");
  assert.equal(value.native_app.installed, false);
  assert.equal(value.native_app.running, false);
  assert.equal(value.native_app.holder, null);
  assert.equal(value.native_app.install_guide_url, null);
  assert.equal(value.plugin.package, "dsh-coremail");
  assert.equal(value.plugin.version, null);

  const bare = await createForgeProbe({ now: NOW })();
  assert.equal(bare.native_app.state, "unknown");
});

test("probe guide links come from the native probe first and an optional guide getter second", async () => {
  const fromGetter = await createForgeProbe({ nativeApp: appStub({ install_guide_url: null }), guideUrl: () => GUIDE, now: NOW })();
  assert.equal(fromGetter.native_app.install_guide_url, GUIDE);

  const throwingGetter = await createForgeProbe({ nativeApp: appStub({ install_guide_url: null }), guideUrl: () => { throw new Error("no origin"); }, now: NOW })();
  assert.equal(throwingGetter.native_app.install_guide_url, null);
});

test("the probe still reports an ISO timestamp when the injected clock is unusable", async () => {
  const value = await createForgeProbe({ nativeApp: appStub(), now: () => { throw new Error("clock"); } })();
  assert.ok(Number.isFinite(Date.parse(value.observed_at)));
});

test("the static integration document is the readable boundary without state", () => {
  const doc = forgeIntegrationDocument({ guideUrl: GUIDE });
  assert.equal(doc.schema_version, 1);
  assert.deepEqual(doc.integration, FORGE_INTEGRATION);
  assert.equal(doc.deep_links.open, "zy-mail://open");
  assert.equal(doc.guides.install, GUIDE);
  assert.equal(doc.probe_path, FORGE_PROBE_PATH);
  assert.equal(forgeIntegrationDocument().guides.install, null);
});

test("both Forge routes are exact, unguarded and at the documented paths", () => {
  const routes = createForgeRoutes({ probe: async () => ({ fake: true }), guideUrl: GUIDE });
  assert.equal(routes.length, 2);
  assert.deepEqual(routes.map((route) => ({ kind: route.kind, path: route.path })), [
    { kind: "exact", path: "/dsh-mail/forge-probe" },
    { kind: "exact", path: "/dsh-mail/forge-integration" },
  ]);
  assert.equal(FORGE_PROBE_PATH, "/dsh-mail/forge-probe");
  assert.equal(FORGE_INTEGRATION_PATH, "/dsh-mail/forge-integration");
  for (const route of routes) assert.equal(typeof route.resource, "function");
});

test("the probe route serves GET as JSON with no-store/security headers and HEAD without a body", async () => {
  const probe = createForgeProbe({ nativeApp: appStub(), now: NOW });
  const [probeRoute] = createForgeRoutes({ probe, guideUrl: GUIDE });
  const get = await probeRoute.resource(new Request("http://127.0.0.1:12345/dsh-mail/forge-probe"));
  assert.equal(get.status, 200);
  assert.equal(get.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(get.headers.get("cache-control"), "no-store");
  assert.equal(get.headers.get("x-content-type-options"), "nosniff");
  assert.equal(get.headers.get("referrer-policy"), "no-referrer");
  const body = await get.json();
  assert.equal(body.readonly, true);
  assert.equal(body.native_app.state, "running");

  const head = await probeRoute.resource(new Request("http://127.0.0.1:12345/dsh-mail/forge-probe", { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("the probe route rejects non-read methods with 405 and an Allow header", async () => {
  const [probeRoute, integrationRoute] = createForgeRoutes({ probe: async () => ({ ok: true }), guideUrl: GUIDE });
  for (const [route, path] of [[probeRoute, FORGE_PROBE_PATH], [integrationRoute, FORGE_INTEGRATION_PATH]]) {
    const response = await route.resource(new Request("http://127.0.0.1:12345" + path, { method: "POST" }));
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "GET, HEAD");
    assert.equal((await response.json()).error.code, "METHOD_NOT_ALLOWED");
  }
});

test("a missing or throwing probe is 503 FORGE_PROBE_UNAVAILABLE while integration stays static", async () => {
  for (const probe of [undefined, null, async () => null, async () => { throw new Error("boom"); }]) {
    const [probeRoute, integrationRoute] = createForgeRoutes({ probe, guideUrl: GUIDE });
    const failed = await probeRoute.resource(new Request("http://127.0.0.1:12345/dsh-mail/forge-probe"));
    assert.equal(failed.status, 503);
    assert.equal((await failed.json()).error.code, "FORGE_PROBE_UNAVAILABLE");

    const ok = await integrationRoute.resource(new Request("http://127.0.0.1:12345/dsh-mail/forge-integration"));
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).probe_path, FORGE_PROBE_PATH);
  }
});

test("the probe route never lets a POST fall through to a 503 and the integration route echoes its guide", async () => {
  const [probeRoute, integrationRoute] = createForgeRoutes({ probe: undefined, guideUrl: GUIDE });
  const post = await probeRoute.resource(new Request("http://127.0.0.1:12345/dsh-mail/forge-probe", { method: "POST" }));
  assert.equal(post.status, 405);

  const integration = await integrationRoute.resource(new Request("http://127.0.0.1:12345/dsh-mail/forge-integration"));
  assert.equal(integration.status, 200);
  assert.equal(integration.headers.get("cache-control"), "no-store");
  const doc = await integration.json();
  assert.equal(doc.guides.install, GUIDE);
  assert.equal(doc.integration.mode, "external-native-and-plugin");
});

test("Forge route output carries no mail data, paths or control tokens", async () => {
  const probe = createForgeProbe({ nativeApp: appStub(), now: NOW });
  const [probeRoute, integrationRoute] = createForgeRoutes({ probe, guideUrl: GUIDE });
  const probeText = await (await probeRoute.resource(new Request("http://127.0.0.1:12345/dsh-mail/forge-probe"))).text();
  const integrationText = await (await integrationRoute.resource(new Request("http://127.0.0.1:12345/dsh-mail/forge-integration"))).text();
  for (const text of [probeText, integrationText]) {
    assert.equal(text.includes("secret-token"), false);
    assert.equal(text.includes("@example.com"), false);
    assert.equal(text.includes("/Users/"), false);
    assert.equal(text.includes("token"), false);
  }
});
