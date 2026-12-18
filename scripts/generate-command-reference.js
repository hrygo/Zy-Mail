#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { COMMAND_CATALOG } from "../src/cli/command-catalog.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The command reference is generated into the distributed CLI Skill.
const OUTPUT = resolve(ROOT, "skill/references/command-reference.md");

function optionText(options = []) {
  return options.map((item) => `- \`${item.flag}\` — ${item.description}`).join("\n");
}

const GROUP_LABELS = {
  pipeline: "日报与巡逻",
  session: "邮箱会话",
  system: "运行状态与配置",
  data: "读取、起草与维护",
  install: "安装与升级",
  misc: "其他",
};

export function generateCommandReference(catalog = COMMAND_CATALOG) {
  const sections = [
    "# zy-mail 命令参考",
    "",
    "> 本文件由 `COMMAND_CATALOG` 生成。参数细节以 `zy-mail <command> --help` 的当前输出为准。",
    "> 按需查阅，不要通读：在线时可先用 `zy-mail help` 取命令总览、用 `zy-mail <command> --help`",
    "> 或 `zy-mail schema <command> <subcommand>` 取单个入口的参数；本文件只用于离线检索、",
    "> 按能力筛选命令，或 CLI 不可用时核对契约。",
    "",
  ];
  const groups = Map.groupBy(catalog, (entry) => entry.group);
  for (const [group, entries] of groups) {
    const links = entries.map(({ name }) => `[${name}](#zy-mail-${name})`).join(" · ");
    sections.push(`- **${GROUP_LABELS[group] ?? group}** ${links}`);
  }
  sections.push("");
  for (const entry of catalog) {
    sections.push(`## zy-mail ${entry.name}`, "", entry.description, "");
    if (entry.aliases?.length) sections.push(`- aliases: ${entry.aliases.map((value) => `\`${value}\``).join(", ")}`);
    sections.push(`- side effects: ${entry.sideEffectClass.join(", ")}`);
    sections.push(`- supports --agent-json: ${entry.supportsAgentJson ? "yes" : "no"}`);
    sections.push(`- input schema: \`${entry.inputSchema}\``);
    sections.push(`- result schema: \`${entry.resultSchema}\``);
    if (entry.deprecatedOptions?.length) sections.push(`- deprecated options: ${entry.deprecatedOptions.map((value) => `\`${value}\``).join(", ")}`);
    if (entry.options?.length) sections.push("", "Options", "", optionText(entry.options));
    if (entry.subcommands?.length) sections.push("", "Subcommands", "", entry.subcommands.map((item) => `- \`${item.name}\` — ${item.description}`).join("\n"));
    if (entry.filters) sections.push("", `Filters: ${entry.filters}`);
    sections.push("");
  }
  return `${sections.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}

export function commandReferencesMatch(actual, expected) {
  return actual.replaceAll("\r\n", "\n") === expected.replaceAll("\r\n", "\n");
}

export function writeCommandReference(outputPath = OUTPUT) {
  writeFileSync(outputPath, generateCommandReference(), "utf8");
  return outputPath;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  const generated = generateCommandReference();
  if (check) {
    if (!existsSync(OUTPUT) || !commandReferencesMatch(readFileSync(OUTPUT, "utf8"), generated)) {
      console.error("Command reference is stale; run the generator with --write.");
      process.exitCode = 1;
    }
  } else {
    writeFileSync(OUTPUT, generated, "utf8");
    console.log(OUTPUT);
  }
}
