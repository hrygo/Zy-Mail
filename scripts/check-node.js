#!/usr/bin/env node
/**
 * check-node.js — Node 版本检测与交互式升级引导。
 *
 * node:sqlite（zy-mail 的内置数据库驱动）对 Node 版本有下限，且在不同版本下体验不同。
 * 本脚本把当前 Node 版本分三档：
 *
 *   最佳符合  Node 24.15+ LTS  node:sqlite 已 RC，且使用长期支持版本
 *   高于推荐  >Node 24           当前版本可用，无需切换或降级
 *   符合要求  ≥22.16.0         项目所需 DatabaseSync timeout 可用
 *   必须升级  <22.16.0         不满足 Zy-Mail 的 node:sqlite API 契约
 *
 * 用法：
 *   node scripts/check-node.js            交互模式：检测 + 询问是否升级 + 执行
 *   node scripts/check-node.js --check    非交互：仅报告（供安装器 / CI 调用）
 *
 * 退出码：0 = 可用（完美符合 / 推荐升级），1 = 必须升级（阻断后续安装）
 *
 * 升级执行说明：
 *   - fnm / volta 是独立二进制，可在本脚本的子进程里直接安装并设为默认。
 *   - nvm 是 shell 函数，子进程无法调用；brew 改的是单独 keg。这两种情况脚本会
 *     打印精确命令，请用户在当前 shell 执行后重新运行安装器。
 */
import { createInterface } from "node:readline";
import { execFileSync } from "node:child_process";
import { accessSync, constants as fsConstants, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { installerCommand, safeExecFileSync } from "../src/install/process.js";

export const MIN_NODE_VERSION = Object.freeze([22, 16, 0]);
export const RECOMMENDED_NODE_MAJOR = 24;
const RECOMMENDED_SQLITE_RC_VERSION = Object.freeze([24, 15, 0]);

function gte(version, boundary) {
  for (let index = 0; index < boundary.length; index += 1) {
    const current = Number(version[index] || 0);
    if (current > boundary[index]) return true;
    if (current < boundary[index]) return false;
  }
  return true;
}

export function nodeVersion() {
  const [maj, min, patch] = process.versions.node.split(".").map(Number);
  return { maj, min, patch };
}

export function classify({ maj, min, patch = 0 }) {
  const version = [maj, min, patch];
  if (!gte(version, MIN_NODE_VERSION)) {
    return { tier: "required", label: "必须升级", exit: 1,
      note: `Zy-Mail 需要较新的 Node（≥ ${MIN_NODE_VERSION.join(".")}）才能正常运行。` };
  }
  if (maj === RECOMMENDED_NODE_MAJOR && gte(version, RECOMMENDED_SQLITE_RC_VERSION)) {
    return { tier: "recommended", label: "最佳符合", exit: 0,
      note: "当前 Node 24 LTS 与 Zy-Mail 匹配得最好，无需任何操作。" };
  }
  if (maj > RECOMMENDED_NODE_MAJOR) {
    return { tier: "supported", label: "高于推荐", exit: 0,
      note: "当前版本可以运行 Zy-Mail；版本高于当前推荐版本，无需切换或降级。" };
  }
  return { tier: "supported", label: "符合最低要求", exit: 0,
    note: "当前版本可以运行 Zy-Mail；面向普通用户仍推荐最新 Node 24 LTS。" };
}

/** Verify the exact node:sqlite behavior used by Zy-Mail. */
export async function probeSqliteRuntime({ DatabaseSyncImpl } = {}) {
  let database;
  try {
    // Dynamic import preserves a readable version error on older Node releases.
    const Database = DatabaseSyncImpl || (await import("node:sqlite")).DatabaseSync;
    database = new Database(":memory:", { timeout: 100 });
    database.exec("CREATE TABLE runtime_probe (id INTEGER PRIMARY KEY, value TEXT); BEGIN; INSERT INTO runtime_probe(value) VALUES ('ok'); COMMIT;");
    const row = database.prepare("SELECT value FROM runtime_probe WHERE id = 1").get();
    if (row?.value !== "ok") throw new Error("node:sqlite probe returned an unexpected result");
    database.close();
    return { ok: true, code: "SQLITE_RUNTIME_READY" };
  } catch (error) {
    try { database?.close(); } catch {}
    return { ok: false, code: "SQLITE_RUNTIME_UNAVAILABLE", message: error?.message || String(error) };
  }
}

/** 推荐的升级目标大版本（版本管理器会解析为该大版本的最新小版本）。 */
export function upgradeTarget() {
  return String(RECOMMENDED_NODE_MAJOR);
}

/** 检测系统上可用的 Node 版本管理器。 */
function detectManager() {
  if (process.env.VOLTA_HOME || which("volta")) return "volta";
  if (which("fnm")) return "fnm";
  if (process.env.NVM_DIR || process.env.NVM_HOME) return "nvm";
  if (process.platform === "darwin" && which("brew")) return "brew";
  return null;
}

function which(bin) {
  try {
    if (process.platform === "win32") {
      execFileSync("where.exe", [bin], { stdio: "ignore" });
    } else {
      const found = String(process.env.PATH || "").split(delimiter).filter(Boolean).some((directory) => {
        try {
          accessSync(join(directory, bin), fsConstants.X_OK);
          return true;
        } catch {
          return false;
        }
      });
      if (!found) return false;
    }
    return true;
  }
  catch { return false; }
}

/**
 * 返回 { runnable: bool, cmd: string }。runnable=true 表示脚本可自行执行。
 * platform / arch 可注入，便于在任意主机上验证各平台的引导文案。
 */
export function upgradePlan(manager, target, { platform = process.platform, arch = process.arch } = {}) {
  // target 只允许纯数字大版本号（来自 upgradeTarget 的硬编码值）；防御性校验，
  // 避免未来改动把任意字符串拼进 shell 命令。
  if (!/^\d+$/.test(String(target))) {
    return { runnable: false, cmd: `# 内部错误：非法的升级目标版本号 ${JSON.stringify(target)}`, commands: [] };
  }
  switch (manager) {
    case "fnm":
      return {
        runnable: true,
        cmd: `fnm install ${target} && fnm default ${target}`,
        commands: [["fnm", ["install", String(target)]], ["fnm", ["default", String(target)]]],
      };
    case "volta":
      return { runnable: true, cmd: `volta install node@${target}`, commands: [["volta", ["install", `node@${target}`]]] };
    case "nvm":
      // nvm 是 shell 函数，子进程里不可用——必须由用户在交互 shell 执行。
      return { runnable: false, cmd: `nvm install ${target} && nvm alias default ${target}`, commands: [] };
    case "brew":
      return { runnable: false, cmd: `brew install node@${target} && brew link --overwrite node@${target}`, commands: [] };
    default:
      // Linux 上 fnm/volta 常不存在，而发行版自带的 nodejs 往往远低于下限
      // （Debian 10 / UOS 20 系只有 10.x）。给出免 root 的官方压缩包路径，
      // 而不是让用户自己去 nodejs.org 上猜该下哪一个包。
      if (platform === "linux") {
        const variant = arch === "arm64" ? "linux-arm64" : arch === "x64" ? "linux-x64" : `linux-${arch}`;
        // Comment-prefixed lines look like an explanation, so a reader selects
        // them and pastes a shell that does nothing. Give real, copyable lines
        // and keep the explanation in its own field.
        return {
          runnable: false,
          hint: "这台机器没有 Node 版本管理器；Linux 不用管理员权限也能装（软件源里的 nodejs 一般过旧）。请在终端依次执行下面三行，然后重新运行安装命令：",
          cmd: [
            `curl -fsSLO https://nodejs.org/dist/latest-v${target}.x/node-v${target}.*-${variant}.tar.gz`,
            `tar xf node-v${target}.*-${variant}.tar.gz`,
            `export PATH="$PWD/node-v${target}.*-${variant}/bin:$PATH"`,
          ].join("\n"),
          commands: [],
        };
      }
      // No version manager and no official tarball path: the only next step is
      // a GUI installer from nodejs.org. That is prose, not a shell command.
      // Leaving cmd empty stops the same sentence from being printed twice —
      // once as an explanation, once disguised as a copyable command.
      return {
        runnable: false,
        hint: `这台机器需要手动装一下 Node：打开 https://nodejs.org，下载 Node ${target}.x 的 LTS 安装包，一路点「下一步」即可，装好后重新运行安装命令。`,
        cmd: "",
        commands: [],
      };
  }
}

/**
 * The lines worth showing as copyable commands. A prose-only plan (no version
 * manager on macOS/Windows) yields an empty list, so its guidance is never
 * printed a second time in command colours.
 */
export function upgradePlanCommandLines(plan) {
  const cmd = String(plan?.cmd ?? "");
  return cmd ? cmd.split("\n") : [];
}

function ask(q) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(q, (a) => { rl.close(); resolve(a.trim().toLowerCase()); }));
}

const C = {
  green: (s) => `\x1b[32m${s}\x1b[39m`, yellow: (s) => `\x1b[33m${s}\x1b[39m`,
  red: (s) => `\x1b[31m${s}\x1b[39m`, bold: (s) => `\x1b[1m${s}\x1b[22m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`, cyan: (s) => `\x1b[36m${s}\x1b[39m`,
};
const tierColor = { recommended: C.green, supported: C.yellow, required: C.red };

/** The one-line verdict `--check` prints when nothing is blocking. */
function checkOnlyLabel(info, v) {
  if (info.tier === "recommended") return "最佳匹配版本";
  if (v.maj > RECOMMENDED_NODE_MAJOR) return "高于推荐版本，无需降级";
  return `可用，无需操作（推荐 Node ${RECOMMENDED_NODE_MAJOR} LTS，非必须）`;
}

/** Version manager plus the command that would move this machine up a major. */
function printUpgradePlan(info) {
  const target = upgradeTarget(info.tier);
  const manager = detectManager();
  const plan = upgradePlan(manager, target);

  console.log(`  ${C.dim("当前 Node 安装方式：")}${manager || "系统直接安装"}`);
  const commandLines = upgradePlanCommandLines(plan);
  if (plan.hint) {
    // Prose first, then only real commands. When there is nothing copyable the
    // explanation stands alone instead of being repeated as a fake command.
    console.log(`  ${plan.hint}`);
    for (const line of commandLines) console.log(`    ${C.cyan(line)}`);
  } else if (String(plan.cmd ?? "").startsWith("#")) {
    console.log(commandLines.map((line) => `  ${C.cyan(line)}`).join("\n"));
  } else if (commandLines.length) {
    console.log(`  ${C.dim("推荐切换命令：")} ${C.cyan(plan.cmd)}`);
  }
  return { target, manager, plan };
}

async function main() {
  const checkOnly = process.argv.includes("--check");
  const installCommand = installerCommand();
  const v = nodeVersion();
  const info = classify(v);
  const color = tierColor[info.tier];
  const sqlite = info.tier === "required" ? { ok: true } : await probeSqliteRuntime();

  if (checkOnly) {
    // `--check` is the installer's gate, not a consultation. When the runtime is
    // usable there is nothing to decide, and the passing gate used to print a
    // version manager plus a command that rewrites the global Node — an
    // unanswerable recommendation ("brew link --overwrite"?) at the exact moment
    // the user is waiting for an install to start. Only a blocked install earns
    // the full explanation; anything else is one line.
    if (sqlite.ok && info.tier !== "required") {
      console.log(`\n${C.green("●")} Node ${process.version} — ${checkOnlyLabel(info, v)}\n`);
      process.exit(0);
    }
    console.log(`\n${color("●")} Node 版本检测：${C.bold(process.version)}`);
    console.log(`  ${color(C.bold(info.label))} — ${info.note}`);
    if (!sqlite.ok) {
      console.error(`  ${C.red("✗")} 功能自检未通过：${sqlite.message}`);
      console.error(`  请安装最新 Node ${RECOMMENDED_NODE_MAJOR} LTS 后重新运行安装器。\n`);
      process.exit(1);
    }
    printUpgradePlan(info);
    console.log(`\n${C.red("✗ 必须升级后才能继续。")}\n`);
    process.exit(info.exit);
  }

  console.log(`\n${color("●")} Node 版本检测：${C.bold(process.version)}`);
  console.log(`  ${color(C.bold(info.label))} — ${info.note}`);

  if (info.tier !== "required") {
    if (!sqlite.ok) {
      console.error(`  ${C.red("✗")} 功能自检未通过：${sqlite.message}`);
      console.error(`  请安装最新 Node ${RECOMMENDED_NODE_MAJOR} LTS 后重新运行安装器。\n`);
      process.exit(1);
    }
    console.log(`  ${C.green("✔")} 功能自检通过。`);
  }

  if (info.tier === "recommended") {
    console.log(`  ${C.green("✔")} 当前版本是 Zy-Mail 的最佳匹配版本。\n`);
    process.exit(0);
  }

  if (info.tier === "supported" && v.maj > RECOMMENDED_NODE_MAJOR) {
    console.log(`  ${C.green("✔")} 当前版本高于推荐版本，无需切换或降级。\n`);
    process.exit(0);
  }

  // Interactive: the user asked for advice, so give the whole of it.
  const { target, plan } = printUpgradePlan(info);

  if (info.tier === "supported") {
    const ans = await ask(`\n当前版本可用。要切换到推荐的 Node ${target} LTS 吗？（会改变本机默认的 Node 版本）[y/N] `);
    if (ans !== "y") { console.log(C.dim("  保持当前版本。Node 版本与功能自检均已通过。\n")); process.exit(0); }
  } else {
    const ans = await ask(`\n必须升级才能运行 zy-mail。是否现在升级到 Node ${target}.x？[Y/n] `);
    if (ans === "n") { console.log(C.red(`  已取消。请手动升级后重新运行 ${installCommand}。\n`)); process.exit(1); }
  }

  if (plan.runnable) {
    console.log(`\n执行：${C.cyan(plan.cmd)}\n`);
    try {
      for (const [command, commandArgs] of plan.commands || []) {
        safeExecFileSync(command, commandArgs, { stdio: "inherit" });
      }
      console.log(`\n${C.green("✔")} 升级命令已执行。${C.bold("请新开一个终端（或重新 source shell）后重新运行安装器。")}\n`);
    } catch (e) {
      console.error(`\n${C.red("✗")} 升级执行失败：${e.message}`);
      console.error(`请手动执行：${C.cyan(plan.cmd)}\n`);
      process.exit(1);
    }
  } else {
    const commandLines = upgradePlanCommandLines(plan);
    console.log(`\n${C.yellow("○")} 这一步需要你手动完成（脚本不会替你改动系统里的 Node）。`);
    if (plan.hint) console.log(C.dim(`  ${plan.hint}`));
    if (commandLines.length) {
      console.log("  请在当前终端依次运行：");
      for (const line of commandLines) console.log(`  ${C.cyan(line)}`);
    }
    // A hint already ends with the next step ("重新运行安装命令"); printing a
    // second "重新运行安装器" here would just repeat it.
    if (!plan.hint) console.log(C.bold(`  完成后重新运行 \`${installCommand}\`。\n`));
  }
  process.exit(info.exit);
}

const isMain = process.argv[1] && (() => {
  try {
    const scriptPath = fileURLToPath(import.meta.url);
    return scriptPath.endsWith("check-node.js") && realpathSync(scriptPath) === realpathSync(process.argv[1]);
  }
  catch { return false; }
})();
if (isMain) {
  main().catch((e) => {
  console.error(`\n✗ Node 版本检查自身出错：${e?.message || e}`);
  console.error("这不影响你的电脑。请重新运行安装命令再试一次；若仍然失败，请把上面的信息发给给你安装包的人。");
  process.exit(1);
});
}
