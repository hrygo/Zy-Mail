import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(tmpdir(), "zymail-daily-schedule-status-"));
const isolation = { HOME: root, ZYMAIL_HOME: join(root, ".zymail"), XDG_DATA_HOME: join(root, "xdg") };
const originalEnv = Object.fromEntries(Object.keys(isolation).map((key) => [key, process.env[key]]));
Object.assign(process.env, isolation);
after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const { config } = await import("../src/config.js");
const { createDatabase } = await import("../src/db/driver.js");
const { checkAutomation, getAutomationVerification } = await import("../src/doctor/completion.js");
const { paths } = await import("../src/paths.js");
const { buildWebuiServer } = await import("../src/webui/server.js");

const HOST = "127.0.0.1:12345";
const STATUS_URL = "/api/daily-schedule/status";
const CLI_PATH = fileURLToPath(new URL("../bin/zy-mail.js", import.meta.url));
const PLAN_ID = "private-daily-id";
const EMAIL = "alice.private@example.invalid";
const MAILBOX_HINT = "a***@example.invalid";
const EMPTY_STATUS = {
  status: "disabled",
  has_plan_hint: false,
  expired: false,
  provider: null,
  verified_at: null,
  mailbox_hint: "未配置邮箱",
};

const distDir = join(root, "dist");
mkdirSync(distDir);
writeFileSync(join(distDir, "index.html"), "<!doctype html><html><head></head><body></body></html>");

beforeEach(() => rmSync(paths.config, { recursive: true, force: true }));

async function fixture(t, { strictHost = false } = {}) {
  const db = createDatabase(":memory:");
  const app = await buildWebuiServer({ db, distDir, strictHost, localSessionHosts: [HOST] });
  t.after(async () => {
    await app.close();
    db.close();
  });
  const page = await app.inject({ url: "/", headers: { host: HOST } });
  const nonce = page.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(nonce);
  const session = await app.inject({
    method: "POST",
    url: "/api/local-session/bootstrap",
    headers: { host: HOST, "content-type": "application/json", "x-zymail-ui": "1" },
    payload: { nonce },
  });
  assert.equal(session.statusCode, 200);
  const cookie = session.headers["set-cookie"].split(";", 1)[0];
  const status = async (options = {}) => app.inject({ url: STATUS_URL, headers: { host: HOST, cookie }, ...options });
  return { app, cookie, status };
}

function configure(input) {
  const result = spawnSync(process.execPath, [CLI_PATH, "configure", "--stdin-json", "--agent-json"], {
    env: { ...process.env, ...isolation, NODE_ENV: "test" },
    encoding: "utf8",
    input: JSON.stringify(input),
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(JSON.parse(result.stdout).code, "CONFIGURED");
}

test("daily schedule GET and HEAD require a valid LocalSession on the actual listener", async (t) => {
  const { app, cookie, status } = await fixture(t);
  for (const method of ["GET", "HEAD"]) {
    const missing = await app.inject({ method, url: STATUS_URL, headers: { host: HOST } });
    assert.equal(missing.statusCode, 401);
    assert.equal(missing.headers["cache-control"], "no-store");
    const forged = await status({ method, headers: { host: HOST, cookie: "zymail_local_session=invalid" } });
    assert.equal(forged.statusCode, 401);
    const wrongHost = await status({ method, headers: { host: "127.0.0.1:8765", cookie } });
    assert.equal(wrongHost.statusCode, 403);
    const foreignOrigin = await status({ method, headers: { host: HOST, cookie, origin: "https://other.invalid" } });
    assert.equal(foreignOrigin.statusCode, 403);
  }
  assert.equal((await status({ method: "HEAD" })).statusCode, 200);
  const response = await status();
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.deepEqual(response.json(), EMPTY_STATUS);
});

test("an open WebUI sees CLI registration and clearing without reloading its cached configuration", async (t) => {
  const { status } = await fixture(t, { strictHost: true });
  assert.deepEqual((await status()).json(), EMPTY_STATUS);
  configure({ name: "Private Name", email: EMAIL, automation_enabled: true });
  assert.deepEqual((await status()).json(), {
    ...EMPTY_STATUS, status: "needs_action", mailbox_hint: MAILBOX_HINT,
  });

  const verifiedAt = new Date().toISOString();
  configure({
    automation_provider: "codex", automation_daily_id: PLAN_ID, automation_verified_at: verifiedAt,
  });
  const savedConfig = readFileSync(paths.config, "utf8");
  const ready = await status();
  assert.equal(ready.statusCode, 200);
  assert.deepEqual(ready.json(), {
    status: "external_ready", has_plan_hint: true, expired: false,
    provider: "codex", verified_at: verifiedAt, mailbox_hint: MAILBOX_HINT,
  });
  for (const privateValue of [PLAN_ID, EMAIL, "Private Name", paths.config]) {
    assert.equal(ready.body.includes(privateValue), false);
  }
  assert.equal(readFileSync(paths.config, "utf8"), savedConfig);
  assert.equal(config.automation, null);

  configure({
    automation_enabled: false, automation_provider: "", automation_daily_id: "", automation_verified_at: "",
  });
  assert.deepEqual((await status()).json(), { ...EMPTY_STATUS, mailbox_hint: MAILBOX_HINT });
});

test("the status separates expired receipts from future and incomplete registrations", async (t) => {
  const { status } = await fixture(t);
  const now = Date.now();
  const old = new Date(now - 31 * 86_400_000).toISOString();
  const cases = [
    { verifiedAt: old, planId: PLAN_ID, provider: "codex", expired: true },
    { verifiedAt: new Date(now + 6 * 60_000).toISOString(), planId: PLAN_ID, provider: "codex", expired: false },
    { verifiedAt: old, planId: "", provider: "codex", expired: false },
    { verifiedAt: old, planId: PLAN_ID, provider: "", expired: false },
    { verifiedAt: "invalid", planId: PLAN_ID, provider: "codex", expired: false },
    { verifiedAt: old, planId: PLAN_ID, provider: "/private/scheduler.json", expired: true, providerHint: null },
  ];
  for (const { verifiedAt, planId, provider, expired, providerHint = provider || null } of cases) {
    writeFileSync(paths.config, [
      "[user]",
      `email = "${EMAIL}"`,
      "[automation]",
      "enabled = true",
      `provider = "${provider}"`,
      `daily_schedule_id = "${planId}"`,
      `verified_at = "${verifiedAt}"`,
      "",
    ].join("\n"));
    const response = await status();
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), {
      status: "needs_action", has_plan_hint: !!planId, expired, provider: providerHint,
      verified_at: verifiedAt === "invalid" ? null : verifiedAt,
      mailbox_hint: MAILBOX_HINT,
    });
  }
});

test("daily schedule status and doctor agree at the verification window boundaries", () => {
  const now = new Date("2026-12-02T01:00:00.000Z");
  const thirtyDays = 30 * 86_400_000;
  const fiveMinutes = 5 * 60_000;
  for (const [offset, status, expired] of [
    [-thirtyDays - 1, "needs_action", true],
    [-thirtyDays, "external_ready", false],
    [fiveMinutes, "external_ready", false],
    [fiveMinutes + 1, "needs_action", false],
  ]) {
    const verifiedAt = new Date(now.getTime() + offset).toISOString();
    const automation = { enabled: true, provider: "codex", dailyScheduleId: PLAN_ID, verifiedAt };
    assert.equal(checkAutomation(automation, now).status, status);
    assert.deepEqual(getAutomationVerification(automation, now), {
      status, expired, hasPlanHint: true, verifiedAt,
    });
  }
});

test("a configuration read failure stays distinguishable from missing config without exposing its path", async (t) => {
  const { status } = await fixture(t);
  mkdirSync(paths.config, { recursive: true });
  const response = await status();
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.json().code, "DAILY_SCHEDULE_STATUS_UNAVAILABLE");
  assert.equal(response.body.includes(paths.config), false);
});
