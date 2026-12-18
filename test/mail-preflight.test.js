import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { resolvePlatformPaths } from "../src/platform/paths.js";
import { writeServiceIdentity } from "../src/install/service-identity.js";
import { STORE_LOCATION_FILE } from "../src/install/store-location.js";
import { inspectMailPreflight } from "../src/cli/mail-preflight.js";
import { createEmailTemplateStore } from "../src/services/email-template-profile.js";

const ROOT = resolve(import.meta.dirname, "..");
const CLI = resolve(ROOT, "bin/zy-mail.js");

function createFixture() {
  const home = mkdtempSync(join(tmpdir(), "zymail-mail-preflight-"));
  const xdgDataHome = join(home, "xdg-data");
  const localAppData = join(home, "local-app-data");
  const appData = join(home, "app-data");
  writeFileSync(join(home, "config.toml"), [
    "[user]",
    'name = "预检用户"',
    'email = "preflight@example.invalid"',
    "",
  ].join("\n"), "utf8");
  const installPaths = resolvePlatformPaths({
    home,
    xdgDataHome,
    localAppData,
    appData,
    zymailHome: home,
    platform: process.platform,
  });
  const signaturePath = join(installPaths.appRoot, "templates", "email", "signature.html");
  mkdirSync(dirname(signaturePath), { recursive: true });
  writeFileSync(signaturePath, "<p>本地签名</p>", "utf8");
  return { home, xdgDataHome, localAppData, appData, signaturePath };
}

function runMailCli(fixture, args, input, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args, "--agent-json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: fixture.home,
      USERPROFILE: fixture.home,
      PATH: fixture.home,
      ZYMAIL_HOME: fixture.home,
      XDG_DATA_HOME: fixture.xdgDataHome,
      LOCALAPPDATA: fixture.localAppData,
      APPDATA: fixture.appData,
      NODE_ENV: "test",
      ZYMAIL_POLICY_TEST: "1",
      NO_COLOR: "1",
      ...env,
    },
    input,
  });
}

test("mail preflight returns one local readiness snapshot", () => {
  const fixture = createFixture();
  try {
    const result = runMailCli(fixture, ["mail", "preflight"]);
    const payload = JSON.parse(result.stdout);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(payload.command, "mail");
    assert.equal(payload.status, "ready");
    assert.equal(payload.code, "MAIL_PREFLIGHT_READY");
    assert.equal(payload.data.identity.configured, true);
    assert.equal(payload.data.identity.email, "preflight@example.invalid");
    assert.equal(payload.data.runtime.mode, "source");
    assert.ok(payload.data.templates.count >= 4);
    assert.ok(payload.data.templates.ids.includes("bank-office"));
    assert.equal(payload.data.signature.exists, true);
    assert.equal(payload.data.signature.regular_file, true);
    assert.equal(payload.data.signature.valid, true);
    assert.ok(payload.data.signature.bytes > 0);
    assert.equal(payload.data.signature.provenance, "install");
    assert.equal(payload.data.policy.available, true);
    assert.match(payload.data.webui.review_origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(payload.side_effects.local_read, true);
    assert.equal(payload.side_effects.local_write, false);
    assert.equal(payload.side_effects.remote_read, false);
    assert.equal(result.stdout.includes("本地签名"), false);
  } finally {
    rmSync(fixture.home, { recursive: true, force: true });
  }
});

test("mail preflight inspects the service of the claimed custom data directory",
  { skip: !["darwin", "linux"].includes(process.platform) }, () => {
    const fixture = createFixture();
    try {
      const home = realpathSync(fixture.home);
      const dataHome = join(home, "existing-data");
      const anchor = join(home, ".local", "share", "zy-mail");
      mkdirSync(anchor, { recursive: true, mode: 0o700 });
      mkdirSync(dataHome, { mode: 0o700 });
      writeFileSync(join(anchor, STORE_LOCATION_FILE), JSON.stringify({
        schema: "coremail-installation-v1", store_id: "00000000-0000-4000-8000-000000000084",
        user_home: home, app_root: anchor, data_home: dataHome,
      }), { mode: 0o600 });
      const service = "coremail.test-recovered";
      writeServiceIdentity({ zymailHome: dataHome }, service);
      const serviceCommand = process.platform === "darwin" ? "launchctl" : "systemctl";
      const calls = join(home, "service-calls");
      writeFileSync(join(home, serviceCommand), [
        "#!/bin/sh",
        "printf '%s\\n' \"$*\" >> \"$COREMAIL_TEST_SERVICE_CALLS\"",
        "test \"$*\" = '--user show-environment'",
        "",
      ].join("\n"), { mode: 0o700 });
      const result = runMailCli(fixture, ["mail", "preflight"], undefined, {
        ZYMAIL_HOME: undefined, COREMAIL_TEST_SERVICE_CALLS: calls,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(readFileSync(calls, "utf8").includes(service));
    } finally {
      rmSync(fixture.home, { recursive: true, force: true });
    }
  });

test("mail preflight makes source/installed runtime mismatch explicit without failing", async () => {
  const fixture = createFixture();
  try {
    const data = await inspectMailPreflight({
      identityReader: () => ({
        configured: true,
        name: "预检用户",
        email: "preflight@example.invalid",
        email_user: "preflight",
        source: "config",
        config_path: join(fixture.home, "config.toml"),
        missing_fields: [],
      }),
      runtimeInspector: () => ({
        mode: "source",
        installed: true,
        matches_current: false,
        cli_version: "1.19.10",
      }),
      templateEnvironment: () => ({
        builtin_root: join(fixture.home, "templates"),
        user_root: join(fixture.home, "user-templates"),
        signature_path: fixture.signaturePath,
        templates: [{ id: "bank-office", valid: true }],
      }),
      policyReader: () => ({ status: "ready", available: true, policy_version: "2026.11", expires_at: null }),
      webuiInspector: () => ({
        state: "running",
        service: { registered: true, enabled: true, healthy: true },
        url: "http://127.0.0.1:12345",
      }),
    });
    assert.equal(data.readiness.runtime_compatible, false);
    assert.equal(data.readiness.compose, false);
    assert.ok(data.warnings.some(({ code }) => code === "RUNTIME_SOURCE_MISMATCH"));
  } finally {
    rmSync(fixture.home, { recursive: true, force: true });
  }
});

test("invalid templates do not block ordinary compose readiness", async () => {
  const data = await inspectMailPreflight({
    identityReader: () => ({
      configured: true,
      name: "预检用户",
      email: "preflight@example.invalid",
      email_user: "preflight",
      source: "config",
      config_path: "/example/config.toml",
      missing_fields: [],
    }),
    runtimeInspector: () => ({ mode: "source", installed: false, matches_current: null }),
    templateEnvironment: () => ({
      builtin_root: "/example/templates",
      user_root: "/example/user-templates",
      signature_path: "/example/signature.html",
      templates: [{ id: "bank-office", valid: false }],
    }),
    policyReader: () => ({ status: "ready", available: true, policy_version: "2026.11", expires_at: null }),
    webuiInspector: () => ({
      state: "running",
      service: { registered: true, enabled: true, healthy: true },
      url: "http://127.0.0.1:12345",
    }),
  });

  assert.equal(data.readiness.templates, false);
  assert.equal(data.readiness.compose, true);
  assert.equal(data.readiness.templated_compose, false);
  assert.equal(data.readiness.send, true);
  assert.ok(data.warnings.some(({ code }) => code === "EMAIL_TEMPLATE_INVALID"));
});


test("preflight and selected-template render agree on invalid and empty installed signatures", async t => {
  const fixture = createFixture();
  t.after(() => rmSync(fixture.home, { recursive: true, force: true }));
  const store = createEmailTemplateStore({
    builtinRoot: join(ROOT, "templates", "email"),
    userRoot: join(fixture.home, "user-templates"),
    signaturePath: fixture.signaturePath,
  });
  const inspect = () => inspectMailPreflight({
    identityReader: () => ({ configured: true }),
    runtimeInspector: () => ({ installed: false }),
    templateEnvironment: () => store.describe(),
    policyReader: () => ({ available: true }),
    webuiInspector: () => ({ state: "running", service: { healthy: true } }),
  });
  const render = () => runMailCli(fixture, ["template", "render", "bank-office", "--input", "-", "--format", "text"],
    "邮件正文已确认。");

  const sensitiveFixture = "invalid-shared-signature-fixture";
  writeFileSync(fixture.signaturePath, '<script>' + sensitiveFixture + '</script>', "utf8");
  const unsafe = await inspect();
  const blocked = render();
  assert.equal(JSON.parse(blocked.stdout).code, "EMAIL_TEMPLATE_RENDER_PROFILE_INVALID");
  assert.equal(unsafe.signature.valid, false);
  assert.equal(unsafe.signature.regular_file, true);
  assert.equal(unsafe.readiness.templates, false);
  assert.equal(unsafe.readiness.templated_compose, false);
  assert.equal(unsafe.readiness.compose, true);
  assert.equal(unsafe.readiness.send, true);
  assert.ok(unsafe.warnings.some(({ code }) => code === "SIGNATURE_INVALID"));
  assert.ok(unsafe.templates.invalid_ids.includes("bank-office"));
  assert.equal(JSON.stringify(unsafe).includes(sensitiveFixture), false);

  writeFileSync(fixture.signaturePath, "", "utf8");
  const empty = await inspect();
  const accepted = render();
  assert.equal(accepted.status, 0, accepted.stderr || accepted.stdout);
  assert.equal(empty.signature.valid, true);
  assert.equal(empty.signature.exists, true);
  assert.equal(empty.signature.bytes, 0);
  assert.equal(empty.readiness.templates, true);
  assert.equal(empty.readiness.templated_compose, true);
  assert.ok(empty.templates.ids.includes("bank-office"));
  const result = JSON.parse(accepted.stdout);
  assert.match(result.data.html, /邮件正文已确认/);
  assert.match(result.data.html, /<div data-mail-block="signature"><\/div>/);
});
