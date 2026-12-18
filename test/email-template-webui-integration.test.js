import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";

// Set isolation before importing any application modules: server construction
// may create local knowledge keys even though no mailbox or network is used.
const isolatedRoot = await mkdtemp(join(tmpdir(), "zymail-template-webui-integration-"));
const isolatedEnv = {
  ZYMAIL_HOME: join(isolatedRoot, "zymail"),
  XDG_DATA_HOME: join(isolatedRoot, "xdg"),
  LOCALAPPDATA: join(isolatedRoot, "local"),
  APPDATA: join(isolatedRoot, "app"),
};
const previousEnv = Object.fromEntries(Object.keys(isolatedEnv).map((key) => [key, process.env[key]]));
Object.assign(process.env, isolatedEnv);
after(async () => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(isolatedRoot, { recursive: true, force: true });
});

const { buildWebuiServer } = await import("../src/webui/server.js");
const { createDatabase } = await import("../src/db/driver.js");
const { initSchema } = await import("../src/db/index.js");
const { createHumanComposeService } = await import("../src/services/human-compose-service.js");
const { createEmailTemplateStore, EMAIL_SIGNATURE_PATH } = await import("../src/services/email-template-profile.js");
const { newPublicId } = await import("../src/workspace/ids.js");

const HOST = "127.0.0.1:12345";
const TEMPLATE_IDS = ["professional-formal", "bank-office", "bank-notice", "bank-minutes"];
const SIGNATURE_TEXT = "模板验证团队";
const SOURCES = {
  markdown: "## 模板联动验证\n\n已确认的项目说明。\n\n- 已完成测试\n- 下一步复核\n\n| 事项 | 状态 |\n| --- | --- |\n| 联调 | 完成 |\n\n[资料链接](https://example.test/reference)\n\n<script>alert('probe')</script>",
  html: '<h2>模板联动验证</h2><p style="color:var(--untrusted-color)" onclick="alert(1)">已确认的项目说明。</p><ul><li>已完成测试</li><li>下一步复核</li></ul><table><tr><th>事项</th><th>状态</th></tr><tr><td>联调</td><td>完成</td></tr></table><p><a href="https://example.test/reference">资料链接</a></p><script>alert("probe")</script><form><input name="secret"></form>',
  text: "模板联动验证\n\n已确认的项目说明。\n已完成测试\n下一步复核\n联调：完成",
};

async function fixture(t) {
  const root = await mkdtemp(join(isolatedRoot, "fixture-"));
  const distDir = join(root, "dist");
  await mkdir(distDir);
  await writeFile(join(distDir, "index.html"), "<!doctype html><html><head></head><body>Template route verification</body></html>");
  const signaturePath = join(root, "signature.html");
  await writeFile(signaturePath, `<p><strong>${SIGNATURE_TEXT}</strong></p><p><a href="mailto:qa@example.test">qa@example.test</a></p>`);
  const db = createDatabase(":memory:");
  initSchema(db);
  const humanComposeService = createHumanComposeService({
    db,
    storageRoot: join(root, "compose"),
    sender: { name: "Template QA", email: "qa@example.test" },
  });
  // Real production route registration, LocalSession, template store, renderer
  // and compose persistence; inject never starts a listener or calls /send.
  const app = await buildWebuiServer({
    db,
    distDir,
    humanComposeService,
    emailTemplateStore: createEmailTemplateStore({
      builtinRoot: resolve(import.meta.dirname, "../templates/email"),
      userRoot: join(root, "user-templates"),
      signaturePath,
    }),
    localSessionHosts: [HOST],
    backgroundSync: false,
  });
  t.after(async () => {
    await app.close();
    db.close();
  });
  return { app, db };
}

async function sessionCookie(app) {
  const page = await app.inject({ method: "GET", url: "/", headers: { host: HOST } });
  assert.equal(page.statusCode, 200);
  const nonce = page.body.match(/name="zymail-bootstrap-nonce" content="([A-Za-z0-9_-]+)"/)?.[1];
  assert.ok(nonce, "production index route supplies the LocalSession bootstrap nonce");
  const bootstrap = await app.inject({
    method: "POST",
    url: "/api/local-session/bootstrap",
    headers: jsonHeaders(),
    payload: { nonce },
  });
  assert.equal(bootstrap.statusCode, 200, bootstrap.body);
  return bootstrap.headers["set-cookie"].split(";", 1)[0];
}

test("the installed signature replaces an existing signature on save in every WebUI compose mode", async (t) => {
  const { app, db } = await fixture(t);
  assert.ok(EMAIL_SIGNATURE_PATH.startsWith(isolatedRoot));
  await mkdir(resolve(EMAIL_SIGNATURE_PATH, ".."), { recursive: true });
  await writeFile(EMAIL_SIGNATURE_PATH, '<p><span style="color:#123456">设备默认签名</span></p>');
  t.after(() => rm(EMAIL_SIGNATURE_PATH, { force: true }));
  const headers = jsonHeaders(await sessionCookie(app));
  const original = db.prepare(`INSERT INTO emails (message_id, subject, from_addr, api_mid)
    VALUES ('<original@example.test>', '原主题', 'author@example.test', '2:original')`).run();
  const body = '<p>新邮件内容</p><div data-mail-block="signature">旧签名</div>';
  for (const mode of ["new", "reply", "forward"]) {
    const create = await app.inject({ method: "POST", url: "/api/compose-sessions", headers, payload: {
      request_id: newPublicId("req"), mode,
      ...(mode === "new" ? {} : { source_email_id: Number(original.lastInsertRowid) }),
      to: ["reader@example.test"], subject: "测试正文",
      ...(mode === "new" ? { html_body: body } : {}),
    } });
    assert.equal(create.statusCode, 201, create.body);
    let session = create.json();
    if (mode !== "new") {
      assert.equal(session.html_body, "");
      const firstSave = await app.inject({ method: "PATCH", url: `/api/compose-sessions/${session.compose_id}`, headers, payload: {
        request_id: newPublicId("req"), expected_version: session.version,
        to: session.to, cc: session.cc, bcc: session.bcc, subject: session.subject, html_body: body,
      } });
      assert.equal(firstSave.statusCode, 200, firstSave.body);
      session = firstSave.json();
    }
    assert.match(session.html_body, /<p>新邮件内容<\/p><div data-mail-block="signature" style="margin-top: 24px">/);
    assert.equal(session.html_body.split("设备默认签名").length - 1, 1, mode);
    assert.match(session.html_body, /<span style="color:#123456">设备默认签名<\/span>/);
    assert.doesNotMatch(session.html_body, /旧签名/);

    const edit = await app.inject({ method: "PATCH", url: `/api/compose-sessions/${session.compose_id}`, headers, payload: {
      request_id: newPublicId("req"), expected_version: session.version,
      to: session.to, cc: session.cc, bcc: session.bcc, subject: session.subject, html_body: session.html_body,
    } });
    assert.equal(edit.statusCode, 200, edit.body);
    assert.equal(edit.json().html_body, session.html_body, mode);
  }
});

function jsonHeaders(cookie) {
  return {
    host: HOST,
    ...(cookie ? { cookie } : {}),
    origin: `http://${HOST}`,
    "content-type": "application/json",
    "x-zymail-ui": "1",
    "sec-fetch-site": "same-origin",
  };
}

function assertPortableBody(html, format) {
  assert.match(html, /模板联动验证/);
  assert.match(html, /已完成测试/);
  assert.match(html, /data-mail-block="body"/);
  assert.equal((html.match(/data-mail-block="greeting"/g) || []).length, 1);
  assert.equal((html.match(/data-mail-block="closing"/g) || []).length, 1);
  assert.equal((html.match(/data-mail-block="signature"/g) || []).length, 1);
  assert.equal((html.match(new RegExp(SIGNATURE_TEXT, "g")) || []).length, 1);
  assert.match(html, /href="mailto:qa@example\.test"/);
  assert.doesNotMatch(html, /var\s*\(|<script\b|<form\b|<input\b|onclick\s*=|javascript:|alert\(/i);
  assert.doesNotMatch(html, /data-mail-signature-slot|这里填写基于已确认事实|请在此填写邮件正文/);
  if (format !== "text") {
    assert.match(html, /<h2\b/);
    assert.match(html, /<ul\b/);
    assert.match(html, /<th\b/);
    assert.match(html, /联调/);
    assert.match(html, /href="https:\/\/example\.test\/reference"/);
  }
}

test("production template routes require real LocalSession and protected mutation headers", async (t) => {
  const { app } = await fixture(t);
  const unauthenticated = await app.inject({ method: "GET", url: "/api/email-templates", headers: { host: HOST } });
  assert.equal(unauthenticated.statusCode, 401);
  assert.equal(unauthenticated.json().code, "LOCAL_SESSION_REQUIRED");
  const cookie = await sessionCookie(app);
  const catalog = await app.inject({ method: "GET", url: "/api/email-templates", headers: { host: HOST, cookie } });
  assert.equal(catalog.statusCode, 200, catalog.body);
  assert.equal(catalog.headers["cache-control"], "no-store");
  for (const id of TEMPLATE_IDS) assert.ok(catalog.json().templates.some((item) => item.id === id && item.valid));
  assert.equal(catalog.json().capabilities.dynamic_html, false);
  assert.equal(catalog.json().capabilities.interactive_controls, false);

  const payload = { template_id: "bank-office", source: SOURCES.markdown, source_format: "markdown" };
  const noSession = await app.inject({ method: "POST", url: "/api/email-templates/render", headers: jsonHeaders(), payload });
  assert.equal(noSession.statusCode, 401);
  const noUiHeader = { ...jsonHeaders(cookie) };
  delete noUiHeader["x-zymail-ui"];
  const denied = await app.inject({ method: "POST", url: "/api/email-templates/render", headers: noUiHeader, payload });
  assert.equal(denied.statusCode, 403);
  const crossOrigin = await app.inject({ method: "POST", url: "/api/email-templates/render", headers: { ...jsonHeaders(cookie), origin: "https://example.test" }, payload });
  assert.equal(crossOrigin.statusCode, 403);
});

test("all four shipped templates render three source formats and survive real compose save and reopen", async (t) => {
  const { app, db } = await fixture(t);
  const cookie = await sessionCookie(app);
  for (const templateId of TEMPLATE_IDS) {
    for (const [format, source] of Object.entries(SOURCES)) {
      await t.test(`${templateId} / ${format}`, async () => {
        const renderedResponse = await app.inject({
          method: "POST", url: "/api/email-templates/render", headers: jsonHeaders(cookie),
          payload: { template_id: templateId, source, source_format: format },
        });
        assert.equal(renderedResponse.statusCode, 200, renderedResponse.body);
        const rendered = renderedResponse.json();
        assert.equal(rendered.format, format);
        assertPortableBody(rendered.html, format);
        const createdResponse = await app.inject({
          method: "POST", url: "/api/compose-sessions", headers: jsonHeaders(cookie),
          payload: {
            request_id: newPublicId("req"), mode: "new", to: ["recipient@example.test"], cc: [], bcc: [],
            subject: `${templateId} / ${format}`, html_body: rendered.html,
          },
        });
        assert.equal(createdResponse.statusCode, 201, createdResponse.body);
        const created = createdResponse.json();
        assert.equal(created.status, "editing");
        assert.equal(created.sent_api_mid, null);
        assertPortableBody(created.html_body, format);
        const reopenedResponse = await app.inject({
          method: "GET", url: `/api/compose-sessions/${created.compose_id}`, headers: { host: HOST, cookie },
        });
        assert.equal(reopenedResponse.statusCode, 200, reopenedResponse.body);
        const reopened = reopenedResponse.json();
        assert.equal(reopened.html_body, created.html_body);
        assert.equal(reopened.subject, `${templateId} / ${format}`);
        assert.match(reopened.text_body, /模板联动验证/);
        assert.match(reopened.text_body, /已完成测试/);
      });
    }
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM human_compose_sessions").get().count, 12);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM human_compose_sessions WHERE status != 'editing'").get().count, 0);
});
