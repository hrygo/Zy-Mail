import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const root = mkdtempSync(join(tmpdir(), "zymail-webui-index-html-"));
process.env.HOME = root;
process.env.ZYMAIL_HOME = join(root, ".zymail");
process.env.ZYMAIL_NO_CONFIG_WARNING = "1";
after(() => rmSync(root, { recursive: true, force: true }));

const [
  { rootRelativeWebuiIndex, scopedWebuiIndex },
  { buildWebuiServer },
  { createDatabase },
] = await Promise.all([
  import("../src/webui/index-html.js"),
  import("../src/webui/server.js"),
  import("../src/db/driver.js"),
]);

test("production entry HTML keeps asset references compatible with the loopback verifier", () => {
  const html = '<script type="module" src="./assets/index-A1.js"></script>'
    + '<link rel="stylesheet" href="./assets/index-B2.css">';
  assert.equal(rootRelativeWebuiIndex(html),
    '<script type="module" src="/assets/index-A1.js"></script>'
    + '<link rel="stylesheet" href="/assets/index-B2.css">');
  assert.equal(scopedWebuiIndex(rootRelativeWebuiIndex(html), "/api/dsh-mail/app"),
    '<script type="module" src="/api/dsh-mail/app/assets/index-A1.js"></script>'
    + '<link rel="stylesheet" href="/api/dsh-mail/app/assets/index-B2.css">');
  assert.equal(scopedWebuiIndex("/assets/index-A1.js", "/untrusted"), "/assets/index-A1.js");
});

test("the WebUI scopes production entry assets only through the managed DSH proxy", async (t) => {
  const distDir = join(root, "dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, "index.html"),
    '<!doctype html><html><head><script type="module" src="/assets/index-A1.js"></script></head></html>');
  const db = createDatabase(":memory:");
  const app = await buildWebuiServer({ distDir, db, allowUpdateChecks: false, backgroundSync: false });
  t.after(async () => { await app.close(); db.close(); });

  const host = "127.0.0.1:12345";
  const direct = await app.inject({ url: "/", headers: { host } });
  assert.match(direct.body, /src="\/assets\/index-A1\.js"/);
  for (const url of ["/", "/today"]) {
    const proxied = await app.inject({
      url,
      headers: { host, "x-coremail-proxy-prefix": "/api/dsh-mail/app" },
    });
    assert.equal(proxied.statusCode, 200);
    assert.match(proxied.body, /src="\/api\/dsh-mail\/app\/assets\/index-A1\.js"/);
  }
});
