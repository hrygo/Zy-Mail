import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { safeSpawnSync } from "../../../src/install/process.js";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(PACKAGE_ROOT, "..", "..");
const manifest = JSON.parse(readFileSync(resolve(PACKAGE_ROOT, "package.json"), "utf8"));
const product = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"));
const patch = readFileSync(resolve(PACKAGE_ROOT, "cordis.patch.yml"), "utf8");
const developerGuide = readFileSync(resolve(PACKAGE_ROOT, "DEVELOPMENT.md"), "utf8");
const zh = JSON.parse(readFileSync(resolve(PACKAGE_ROOT, "locale", "zh.json"), "utf8"));
const html = readFileSync(resolve(PACKAGE_ROOT, "assets", "install-guide.html"), "utf8");

test("the package version and dependency are locked to the product manifest", () => {
  assert.equal(manifest.name, "dsh-coremail");
  assert.equal(manifest.private, false);
  assert.equal(manifest.engines.node, ">=22.16");
  assert.equal(manifest.version, product.version);
  assert.equal(manifest.dependencies.zymail, product.version);
  assert.match(manifest.dependencies.zymail, /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u);
});

test("the manifest keeps its description consistent and declares Host and Client", () => {
  assert.ok(manifest.description.trim());
  assert.equal(manifest.description, zh.meta.description);
  assert.equal(manifest.dsh.bundle.patch, "./cordis.patch.yml");
  assert.equal(manifest.dsh.client.platform, "web");
  assert.equal(manifest.dsh.client.immediately, true);
  assert.deepEqual(manifest.exports["./client"], "./client.js");
  assert.equal(manifest.exports["./icon"], "./icon.svg");
  assert.ok(manifest.exports["./locale/*.json"]);
});

test("files ship the client, Host source, static guide and display resources", () => {
  for (const required of [
    "client.js",
    "src",
    "assets/install-guide.html",
    "cordis.patch.yml",
    "locale/*.json",
    "icon.svg",
    "README.md",
    "DEVELOPMENT.md",
  ]) {
    assert.ok(manifest.files.includes(required), `files must include ${required}`);
  }
});

test("ordinary npm packing excludes generated offline and organization-policy caches", (t) => {
  const stage = mkdtempSync(join(tmpdir(), "dsh-mail-ordinary-pack-"));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  writeFileSync(join(stage, "package.json"), JSON.stringify(manifest));
  const policy = join(stage, "bootstrap", "node_modules", "zymail", "policies");
  mkdirSync(policy, { recursive: true });
  writeFileSync(join(policy, "product-profile.json"), '{"synthetic":true}');
  mkdirSync(join(stage, "offline"));
  writeFileSync(join(stage, "offline", "fixture.tgz"), "synthetic artifact");
  const command = process.platform === "win32" ? "npm.cmd" : "npm";
  const packed = safeSpawnSync(command, ["pack", "--json", "--offline", "--ignore-scripts", "--cache", join(stage, "cache")],
    { cwd: stage, encoding: "utf8", timeout: 30_000 });
  assert.equal(packed.status, 0, packed.stderr);
  const parsed = JSON.parse(packed.stdout);
  const [artifact] = Array.isArray(parsed) ? parsed : Object.values(parsed);
  assert.ok(artifact?.files, "npm reports the packed file list");
  assert.deepEqual(artifact.files.map(({ path }) => path), ["package.json"]);
});

test("the bundle patch has one literal, enabled row and publishes no MCP server", () => {
  const ids = [...patch.matchAll(/^\s*- id:\s*([^\s]+)\s*$/gmu)].map((match) => match[1]);
  assert.deepEqual(ids, ["dsh-mail"]);
  // A bare package name would fail to resolve once the marketplace installs the
  // bundle as dsh-coremail. The host anchors package-relative names to file URLs.
  const names = [...patch.matchAll(/^\s*name:\s*([^\s]+)\s*$/gmu)].map((match) => match[1]);
  assert.deepEqual(names, ["./src/index.mjs"]);
  assert.equal((patch.match(/disabled:\s*false/gu) ?? []).length, 1);
  assert.doesNotMatch(patch, /disabled:\s*true/u);
  assert.doesNotMatch(patch, /disabled:\s*!!js/u);
  // No companion row starts Zy-Mail's stdio MCP server any more.
  assert.doesNotMatch(patch, /dsh-mcp-client|mcp-zymail/u);
});

test("marketplace name and internal plugin id stay decoupled (I13)", () => {
  // The public npm name changed to dsh-coremail; the host plugin id, bundle
  // directory, routes and Track B link key must keep their original value.
  assert.equal(manifest.name, "dsh-coremail");
  assert.ok(manifest.keywords.includes("dsh-coremail"));
  assert.match(patch, /^\s*- id: dsh-mail\s*$/mu);
  assert.equal(manifest.dsh.bundle.patch, "./cordis.patch.yml");
  const guide = readFileSync(resolve(PACKAGE_ROOT, "assets", "install-guide.html"), "utf8");
  assert.doesNotMatch(guide, /默认处于禁用状态|默认声明.*disabled: true/u);
});

test("the developer guide describes the Host + Client surface and the no-IAM boundary", () => {
  assert.match(developerGuide, /Host \+ Client/u);
  assert.match(developerGuide, /shell\.overlay|悬浮/u);
  assert.match(developerGuide, /shell\.overlay|面板/u);
  assert.match(developerGuide, /\/api\/dsh-mail/u);
  assert.match(developerGuide, /\/dsh-mail\/install-guide/u);
  assert.match(developerGuide, /setup/iu);
  assert.match(developerGuide, /headless/iu);
  assert.match(developerGuide, /IAM/u);
  assert.match(developerGuide, /不接收凭据/u);
  assert.match(developerGuide, /不代理邮件正文/u);
  // The guide documents the native-app control path, not the retired browser
  // workbench/ensureWebui flow.
  assert.match(developerGuide, /desktop-ipc/u);
  assert.match(developerGuide, /zy-mail:\/\//u);
  assert.match(developerGuide, /forge-probe/u);
  assert.match(developerGuide, /zy-mail doctor --agent-json/u);
  assert.doesNotMatch(developerGuide, /ensureWebui|准备并启动|在浏览器中登录/u);
});

test("the bundled guide is static and carries no external asset besides the download link", () => {
  assert.ok(manifest.files.includes("assets/install-guide.html"));
  assert.doesNotMatch(html, /<script/iu);
  assert.doesNotMatch(html, /<form/iu);
  const urls = html.match(/https?:\/\/[^\s"'<>]+/gu) ?? [];
  assert.ok(urls.length > 0);
  for (const url of urls) assert.equal(url, "https://github.com/hrygo/Zy-Mail/releases/latest");
  assert.doesNotMatch(html, /\/Users\/|\/home\/|[A-Za-z]:\\\\/u);
  assert.ok(html.includes("zy-mail://open"));
  assert.ok(html.includes("desktop-ipc"));
  assert.ok(html.includes("默认启用"));
});
