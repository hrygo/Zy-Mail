#!/usr/bin/env node
/**
 * One-command release preparation helper.
 *
 * Usage:
 *   node scripts/prepare-release.js <version> [--date YYYY-MM-DD]
 *
 * Updates strict-equality version carriers and the stable release-notes file,
 * refreshes the upgrade catalog/policy and
 * product guide PDF, and verifies `test/release-version-consistency.test.js`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { RELEASE_NOTES_FILE, RELEASE_NOTES_HEADING, resolveReleaseNotesRangeStart } from "../src/release/bundle-layout.js";
import { compareVersions } from "../src/upgrade/policy.js";
import { assertReleaseBuildOutput } from "./build-release.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function parseArgs(argv) {
  let version = "";
  let date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--date") {
      date = argv[++index] || "";
    } else if (arg.startsWith("--date=")) {
      date = arg.slice("--date=".length);
    } else if (arg === "--help" || arg === "-h") {
      return { help: true };
    } else if (!arg.startsWith("-") && !version) {
      version = arg.replace(/^v/i, "");
    } else {
      throw new Error(`RELEASE_PREPARE_INVALID: unknown argument: ${arg}`);
    }
  }
  if (!SEMVER_PATTERN.test(version)) {
    throw new Error(`RELEASE_PREPARE_INVALID: version must match X.Y.Z, received "${version}"`);
  }
  if (!DATE_PATTERN.test(date)) {
    throw new Error(`RELEASE_PREPARE_INVALID: date must match YYYY-MM-DD, received "${date}"`);
  }
  return { help: false, version, date };
}

function run(command, args, options = {}) {
  execFileSync(command, args, { cwd: ROOT, stdio: "inherit", ...options });
}

function gitStdout(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
}

function updateJson(relativePath, mutator) {
  const fullPath = resolve(ROOT, relativePath);
  const data = JSON.parse(readFileSync(fullPath, "utf8"));
  mutator(data);
  writeFileSync(fullPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function replaceOnce(relativePath, pattern, replacement, label) {
  const fullPath = resolve(ROOT, relativePath);
  const text = readFileSync(fullPath, "utf8");
  if (!pattern.test(text)) {
    throw new Error(`RELEASE_PREPARE_FAILED: could not locate ${label} in ${relativePath}`);
  }
  const updated = text.replace(pattern, replacement);
  writeFileSync(fullPath, updated, "utf8");
}

function ensureChangelogEntry({ version, date }) {
  const fullPath = resolve(ROOT, "CHANGELOG.md");
  const text = readFileSync(fullPath, "utf8");
  const heading = `## v${version} (`;
  if (text.includes(heading)) return false;

  const anchor = "zy-mail 版本更新记录。\n\n";
  if (!text.includes(anchor)) {
    throw new Error("RELEASE_PREPARE_FAILED: unexpected CHANGELOG.md header");
  }
  const template = [
    `## v${version} (${date})`,
    "",
    "本期重点：TODO 填写本期重点总结。",
    "",
    "✨ 主要功能与改进",
    "",
    "- TODO 补充用户可感知的新增功能与体验改进。",
    "",
    "🔧 稳定性与修复",
    "",
    "- TODO 补充问题影响、原因与处理结果。",
    "",
  ].join("\n");
  writeFileSync(fullPath, text.replace(anchor, `${anchor}${template}`), "utf8");
  return true;
}

function defaultReleaseNotesTemplate({ version, date, rangeStart }) {
  return [
    `# Coremail 版本升级说明（V${rangeStart} → V${version}）`,
    "",
    `发布日期：${date}`,
    "",
    "TODO 填写本版本面向日常办公用户的核心升级概述。",
    "",
    "## 本次优化与改进",
    "",
    "- **TODO 补充重点改进项**：说明用户可感知的变化与收益。",
    "",
    "## 安装和升级",
    "",
    "- **已安装用户（推荐工作台在线升级）**：打开 Zy-Mail 工作台，点击左上角版本号打开「软件更新」面板即可一键下载、验签并平滑重启更新；也可在终端先运行 `zy-mail update check` 获取候选 ID，再执行 `zy-mail update apply --candidate <candidate_id>`。",
    "- **首次安装用户**：将交付目录中的《Zy-Mail 安装步骤》与 `Zy-Mail 根证书.pem` 放到同一文件夹，在该文件夹打开终端（macOS / Linux）或 PowerShell（Windows），按文档复制对应平台的一条命令执行即可；脚本会自动准备 Node.js 运行环境、匿名取包并验签。详见 [安装指南](INSTALL.md)。",
    "",
    "升级时安装器会检查本机数据库的实际结构，无需手动寻找桥接包或逐段安装中间版本：能够直接演进的旧版本将一步完成升级；无法直接转换的旧版本会保持原版继续运行，并生成只读快照与 Agent 辅助迁移交接，确保数据安全。详见 [升级指南](UPGRADE.md)。",
    "",
  ].join("\n");
}

function syncReleaseNotes({ version, date, rangeStart }) {
  const path = resolve(ROOT, RELEASE_NOTES_FILE);
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  const heading = current.split(/\r?\n/u, 1)[0];
  const templateInserted = RELEASE_NOTES_HEADING.exec(heading)?.[2] !== version;
  const body = templateInserted ? defaultReleaseNotesTemplate({ version, date, rangeStart })
    : current.replace(heading, `# Coremail 版本升级说明（V${rangeStart} → V${version}）`)
      .replace(/^发布日期：\d{4}-\d{2}-\d{2}/mu, `发布日期：${date}`);
  writeFileSync(path, body, "utf8");
  return { templateInserted };
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write("Usage: node scripts/prepare-release.js <version> [--date YYYY-MM-DD]\n");
    return;
  }
  const { version, date } = parsed;
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
  if (compareVersions(version, pkg.version) < 0) {
    throw new Error(`RELEASE_PREPARE_INVALID: target ${version} is older than current ${pkg.version}`);
  }
  if (gitStdout(["tag", "-l", `v${version}`])) {
    throw new Error(`RELEASE_PREPARE_INVALID: git tag v${version} already exists`);
  }

  const statePath = resolve(ROOT, ".agents/skills/zymail-release/last-formal-release.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));

  updateJson("package.json", (data) => {
    data.version = version;
  });
  updateJson("package-lock.json", (data) => {
    data.version = version;
    if (data.packages?.[""]) data.packages[""].version = version;
  });
  updateJson("packages/dsh-mail/package.json", (data) => {
    data.version = version;
    if (data.dependencies && Object.hasOwn(data.dependencies, "zymail")) {
      data.dependencies.zymail = version;
    }
  });

  if (existsSync(resolve(ROOT, "desktop/src-tauri/tauri.conf.json"))) {
    updateJson("desktop/src-tauri/tauri.conf.json", (data) => {
      data.version = version;
    });
    replaceOnce(
      "desktop/src-tauri/Cargo.toml",
      /^version = "\d+\.\d+\.\d+"$/m,
      `version = "${version}"`,
      "desktop Cargo package version",
    );
  }

  replaceOnce(
    "docs/USER_GUIDE.md",
    /^(> \*\*版本\*\*: v)\d+\.\d+\.\d+( · \*\*更新日期\*\*: )\d{4}-\d{2}-\d{2}/m,
    `$1${version}$2${date}`,
    "USER_GUIDE header version",
  );
  replaceOnce(
    "docs/PRODUCT_GUIDE.md",
    /^(> v)\d+\.\d+\.\d+( · )/m,
    `$1${version}$2`,
    "PRODUCT_GUIDE header version",
  );
  replaceOnce(
    "docs/product_guide.html",
    /(\bv)\d+\.\d+\.\d+( · )/m,
    `$1${version}$2`,
    "product_guide.html badge version",
  );

  const changelogInserted = ensureChangelogEntry({ version, date });

  run(process.execPath, [join(ROOT, "scripts", "generate-upgrade-catalog.js")]);
  run(process.execPath, [join(ROOT, "scripts", "generate-upgrade-policy.js")]);

  const catalog = JSON.parse(readFileSync(resolve(ROOT, "src/upgrade/source-catalog.json"), "utf8"));
  const rangeStart = resolveReleaseNotesRangeStart({
    targetVersion: version,
    formalState: state,
    catalogReleases: catalog.releases,
  });
  if (!rangeStart || compareVersions(rangeStart, version) >= 0) {
    throw new Error(`RELEASE_PREPARE_INVALID: range start ${rangeStart} must precede ${version}`);
  }
  const notes = syncReleaseNotes({ version, date, rangeStart });

  run(process.execPath, [join(ROOT, "scripts", "generate-pdf.js")]);
  run(process.execPath, ["--test", join(ROOT, "test", "release-version-consistency.test.js")], {
    env: { ...process.env, ZYMAIL_ALLOW_RELEASE_NOTES_TODO: "1" },
  });
  run(process.execPath, [join(ROOT, "scripts", "verify-upgrade-window.js")]);
  run(process.execPath, ["--test", "--test-name-pattern=window gate", join(ROOT, "test", "upgrade-matrix.test.js")]);

  let distPreflight = { ok: true };
  try {
    assertReleaseBuildOutput({ distDir: join(ROOT, "dist"), packageName: pkg.name, allowLaunchers: true });
  } catch (error) {
    distPreflight = { ok: false, error: error.message };
  }
  const next = distPreflight.ok
    ? `Review CHANGELOG.md and ${RELEASE_NOTES_FILE}, commit release files, run npm run release:preflight, then run npm run verify.`
    : `Clean/archive stale artifacts outside dist/ (${distPreflight.error}), review CHANGELOG.md and ${RELEASE_NOTES_FILE}, commit release files, run npm run release:preflight, then run npm run verify.`;

  process.stdout.write(`${JSON.stringify({
    ok: true,
    version,
    date,
    range: `V${rangeStart} → V${version}`,
    changelog_template_inserted: changelogInserted,
    release_notes_template_inserted: notes.templateInserted,
    release_notes: [RELEASE_NOTES_FILE],
    dist_preflight: distPreflight,
    next,
  }, null, 2)}\n`);
}

main();
