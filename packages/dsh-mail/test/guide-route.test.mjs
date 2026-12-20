import assert from "node:assert/strict";
import test from "node:test";

import { createGuideRoute, guideHtml, guideUrlFor } from "../src/guide-route.mjs";

test("guide route returns bundled static HTML with CSP and no Connection", async () => {
  const route = createGuideRoute();
  assert.equal(route.kind, "exact");
  assert.equal(route.path, "/dsh-mail/install-guide");
  const response = await route.resource();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(response.headers.get("content-security-policy"), /default-src 'none'/u);
  assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/u);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const html = await response.text();
  assert.match(html, /Zy-Mail/u);
  assert.doesNotMatch(html, /<script/iu);
  assert.doesNotMatch(html, /<form/iu);
});

test("guide HTML documents the native-app path and carries no external assets or absolute local paths", () => {
  assert.doesNotMatch(guideHtml, /<script/iu);
  assert.doesNotMatch(guideHtml, /<form/iu);
  const urls = guideHtml.match(/https?:\/\/[^\s"'<>]+/gu) ?? [];
  assert.ok(urls.length > 0);
  for (const url of urls) assert.equal(url, "https://github.com/hrygo/Zy-Mail/releases/latest");
  assert.doesNotMatch(guideHtml, /\/Users\/|\/home\/|[A-Za-z]:\\\\/u);
  assert.ok(guideHtml.includes("zy-mail://open"));
  assert.ok(guideHtml.includes("zy-mail://auth/login"));
  assert.ok(guideHtml.includes("zy-mail://mail/"));
  assert.ok(guideHtml.includes("zy-mail://draft/"));
  assert.ok(guideHtml.includes("desktop-ipc"));
  assert.ok(guideHtml.includes("plugin_manager action=set_plugin target=include:dsh-mail enabled=true"));
  assert.ok(guideHtml.includes("默认启用"));
  assert.ok(guideHtml.includes("zy-mail doctor --agent-json"));
  assert.ok(guideHtml.includes("批准与发送只在 Zy-Mail 原生 App 内完成"));
  assert.doesNotMatch(guideHtml, /zy-mail onboard|zy-mail login|zy-mail webui stop|在浏览器中登录|准备并启动/u);
  assert.doesNotMatch(guideHtml, /\/zymail/u);
});

test("guide route rejects methods other than GET and HEAD", async () => {
  const route = createGuideRoute();
  const response = await route.resource({ method: "POST" });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET, HEAD");
});

test("guide URL comes from the web server origin and is null without one", () => {
  assert.equal(guideUrlFor({ getOrigin: () => "http://127.0.0.1:65275" }), "http://127.0.0.1:65275/dsh-mail/install-guide");
  assert.equal(guideUrlFor({ getOrigin: () => { throw new Error("no origin"); } }), null);
  assert.equal(guideUrlFor(null), null);
});
