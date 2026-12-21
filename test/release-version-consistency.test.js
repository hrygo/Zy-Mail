import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { RELEASE_NOTES_HEADING, resolveReleaseNotesRangeStart } from "../src/release/bundle-layout.js";
import { compareVersions } from "../src/upgrade/policy.js";

// A release has to bump the version across several hand-maintained carriers. Forgetting one ships
// a document that describes a different build than the installed one, which is exactly the kind of
// drift an agent then reports back to the user as fact. This test is the checklist, executed
// 校验版本载体一致、唯一更新说明和无版本载体。
const ROOT = resolve(import.meta.dirname, "..");
const read = (relative) => readFileSync(resolve(ROOT, relative), "utf8");

function extractChangelogVersionSection(changelogText, version) {
  const versionEscaped = version.replace(/\./g, "\\.");
  const headingMatch = new RegExp(`^## v${versionEscaped} \\([^\\n]*\\)\\n`, "m").exec(changelogText);
  if (!headingMatch) return "";
  const rest = changelogText.slice(headingMatch.index + headingMatch[0].length);
  const nextHeading = /^## v\d+\.\d+\.\d+ \(/m.exec(rest);
  return nextHeading ? rest.slice(0, nextHeading.index) : rest;
}

test("every released version string agrees with package.json", () => {
  const pkg = JSON.parse(read("package.json"));
  const version = pkg.version;
  const versionEscaped = version.replace(/\./g, "\\.");

  const lock = JSON.parse(read("package-lock.json"));
  assert.equal(lock.version, version, "package-lock.json version");
  assert.equal(lock.packages?.[""]?.version, version, "package-lock.json packages[''] version");

  assert.match(read("CHANGELOG.md"), new RegExp(`^## v${versionEscaped} \\(`, "m"));
  assert.match(read("docs/USER_GUIDE.md"), new RegExp(`\\*\\*版本\\*\\*: v${versionEscaped}`));
  assert.match(read("docs/PRODUCT_GUIDE.md"), new RegExp(`^> v${versionEscaped} `, "m"));
  assert.match(read("docs/product_guide.html"), new RegExp(`\\bv${versionEscaped} ·`, "m"));

  if (existsSync(resolve(ROOT, "desktop/src-tauri/tauri.conf.json"))) {
    const desktop = JSON.parse(read("desktop/src-tauri/tauri.conf.json"));
    assert.equal(desktop.version, version, "desktop/src-tauri/tauri.conf.json version");
    assert.match(read("desktop/src-tauri/Cargo.toml"),
      new RegExp(`^version = "${versionEscaped}"$`, "m"), "desktop/src-tauri/Cargo.toml version");
  }

  // DSH 宿主 bundle 在 import 时锁住自己的版本，只驱动同版本的 Zy-Mail（VERSION_MISMATCH）。
  // 这个载体漏更新时，产品照常安装成功，直到宿主加载插件才失败——1.18.15 就是这样把邮件入口
  // 发成了不可用，而且没有任何门禁覆盖它。
  const hostBundle = JSON.parse(read("packages/dsh-mail/package.json"));
  assert.equal(hostBundle.version, version, "packages/dsh-mail/package.json version");
  assert.equal(hostBundle.dependencies?.zymail, version, "packages/dsh-mail/package.json dependencies.zymail");

  // (a) 唯一更新说明的标题须写明分发区间「V<起点> → V<本次>」。
  // 起点锚定在状态文件：正式分发会把 version 推进到本次版本，因此推进之后不能再用 version 当起点，
  // 否则断言退化成「起点 == 本次版本」而恒真。previous_version 是不可变锚点，记录本次发布所取代的
  // 上一次正式分发版本；待发布相位 package.json 尚未等于状态 version，起点取状态 version。历史上曾把从未正式分发过的
  // v1.17.8 当起点，用户手里的版本与说明对不上。
  const state = JSON.parse(read(".agents/skills/zymail-release/last-formal-release.json"));
  const catalog = JSON.parse(read("src/upgrade/source-catalog.json"));
  const expectedStart = resolveReleaseNotesRangeStart({
    targetVersion: version,
    formalState: state,
    catalogReleases: catalog.releases,
  });
  const notesFile = "docs/RELEASE_NOTES.md";
  const notes = read(notesFile);
  const range = RELEASE_NOTES_HEADING.exec(notes.split(/\r?\n/u, 1)[0]);
  assert.ok(range, `${notesFile} 必须在标题写明分发区间 V<起点> → V<本次版>`);
  assert.equal(range[2], version, "分发区间终点必须是 package.json 版本");
  assert.equal(range[1], expectedStart, "分发区间起点优先锚定上一正式分发版本（last-formal-release.json）");
  assert.ok(compareVersions(range[1], range[2]) < 0, "分发区间起点必须早于终点");
  assert.doesNotMatch(notes, /\.\/install\.sh|\.\\setup\.ps1|单文件在线安装脚本/u, `${notesFile} 安装和升级章节须与当前四件套在线交付口径一致`);
  assert.match(notes, /zy-mail update check/u, `${notesFile} 终端升级说明须包含 update check 命令`);
  assert.doesNotMatch(notes, /zy-mail update apply/u, `${notesFile} 更新只做只读发现，不得引用已退役的 update apply 入口`);

  if (process.env.ZYMAIL_ALLOW_RELEASE_NOTES_TODO !== "1") {
    const currentSection = extractChangelogVersionSection(read("CHANGELOG.md"), version);
    assert.ok(currentSection.trim().length > 0, `CHANGELOG.md v${version} 段落不得为空`);
    assert.doesNotMatch(currentSection, /\bTODO\b/u);
    assert.doesNotMatch(notes, /\bTODO\b/u);
  }

  const releaseNotesFiles = readdirSync(resolve(ROOT, "docs")).filter((name) => /^RELEASE_NOTES.*\.md$/u.test(name));
  assert.deepEqual(releaseNotesFiles, ["RELEASE_NOTES.md"]);
  for (const retired of ["版本更新说明.md", "极速安装与更新指南.md", "一键安装或更新.bat", "一键安装或更新.command", "install.sh", "setup.ps1"]) {
    assert.equal(existsSync(resolve(ROOT, retired)), false, `旧交付文件已收敛：${retired}`);
  }

  // (b) 否定断言：无版本载体不得再出现产品版本号（防止手工回流）。
  // 覆盖当前 major 的全部 minor：只挡当前 minor 的话，v1.16.9 这样的旧版本回流仍然通过。
  // 依赖版本、Node 下限与迁移基线属于独立命名空间，按实测穷举豁免而不是按 minor 猜测。
  const [productMajor] = version.split(".");
  const productVersionPattern = new RegExp(`(?<![0-9])v?${productMajor}\\.\\d+\\.\\d+`, "g");
  const historicalBaselines = new Set(["1.6.0", "1.9.0"]);
  const versionFreeFiles = [
    "README.md",
    "docs/INSTALL.md",
    "docs/QUICK_START.md",
  ];
  for (const file of versionFreeFiles) {
    const found = (read(file).match(productVersionPattern) || [])
      .map((value) => value.replace(/^v/, ""))
      .filter((value) => !historicalBaselines.has(value));
    assert.deepEqual(found, [], `${file} 不得再出现产品版本号`);
  }

  // (c) 稳定引用：UPGRADE.md 只引用无版本路径，不得回退到 RELEASE_NOTES_v<数字>。
  // 注意该文件合法包含 1.6.0 与 22.16.0，故只断言链接形态，不施加版本号正则。
  const upgrade = read("docs/UPGRADE.md");
  assert.doesNotMatch(upgrade, /RELEASE_NOTES_v\d/, "UPGRADE.md 不得引用版本化更新说明");
  assert.match(upgrade, /\(RELEASE_NOTES\.md\)/u, "UPGRADE.md 必须引用稳定的版本更新说明路径");
});

test("resolveReleaseNotesRangeStart prefers the last formal delivery over development versions", () => {
  assert.equal(resolveReleaseNotesRangeStart({
    targetVersion: "1.20.2",
    formalState: { version: "1.18.22", previous_version: "1.18.21" },
    catalogReleases: [{ version: "1.19.10" }, { version: "1.20.0" }, { version: "1.20.1" }],
  }), "1.18.22");

  assert.equal(resolveReleaseNotesRangeStart({
    targetVersion: "1.20.2",
    formalState: { version: "1.20.2", previous_version: "1.20.0" },
    catalogReleases: [{ version: "1.20.0" }, { version: "1.20.1" }],
  }), "1.20.0");
});

test("resolveReleaseNotesRangeStart uses the catalog without an earlier formal delivery", () => {
  assert.equal(resolveReleaseNotesRangeStart({
    targetVersion: "1.20.2",
    catalogReleases: ["1.20.0", { version: "1.20.1" }, { version: "1.20.2" }],
  }), "1.20.1");
});
