/**
 * Text and machine help, driven by the command catalog (single source of
 * truth) plus the lazily loaded command schemas.
 */
import { COMMAND_CATALOG, commandNames, getCommand } from "./command-catalog.js";
import { MAIL_QUERY_COMMANDS } from "../../operations/mail-query-spec.js";
import { C, GROUPS, INSTALL_RESUME_COMMAND, PKG_VERSION, agentJson, rawArgv } from "./context.js";
import { createAgentResult, writeAgentResult } from "./presenter.js";

export function helpText(entry) {
  return String(entry.help || "").replace("重新运行安装器", `重新运行 ${INSTALL_RESUME_COMMAND}`);
}

export function matchingSubcommand(entry, subcommand) {
  if (!subcommand || !entry.subcommands?.length) return null;
  return entry.subcommands.find((item) => item.name === subcommand)
    || entry.subcommands.find((item) => item.name.startsWith(`${subcommand} `)
      || item.name.startsWith(`${subcommand}[`))
    || null;
}

export function optionsForHelp(entry, sub) {
  const key = sub?.name.split(" ")[0];
  const queryOptions = entry.name === "query" && key ? MAIL_QUERY_COMMANDS[key]?.options : undefined;
  return queryOptions
    ? Object.entries(queryOptions).map(([flag, spec]) => ({
      flag: spec.type === "boolean" ? flag : `${flag} <value>`, description: spec.description,
    }))
    : sub?.options ?? entry.options ?? [];
}

export async function showCommandHelp(name, subcommand = null) {
  const entry = getCommand(name);
  if (!entry) {
    console.error(C.red("✗ Unknown command: ") + name);
    process.exit(1);
  }
  const sub = matchingSubcommand(entry, subcommand);
  if (subcommand && !sub) {
    console.error(C.red("✗ Unknown subcommand: ") + `${name} ${subcommand}`);
    if (entry.subcommands?.length) {
      console.error(C.gray("  Available: ") + entry.subcommands
        .map((item) => item.name.split(" ")[0]).join(", "));
    }
    process.exit(1);
  }
  console.log();
  console.log(C.bold(C.cyan(`zy-mail ${entry.name}${sub ? ` ${sub.name}` : ""}`)));
  console.log();
  console.log(sub ? sub.description : helpText(entry));
  console.log();
  const optsPart = entry.options?.length ? " [options]" : "";
  const subPart = entry.subcommands ? " <command>" : "";
  console.log(C.bold("Usage:  ") + (sub ? `zy-mail ${entry.name} ${sub.name}` : "zy-mail " + entry.name + optsPart + subPart));
  const options = optionsForHelp(entry, sub);
  if (options.length) {
    console.log();
    console.log(C.bold("Options:"));
    const maxFlag = Math.max(...options.map((item) => item.flag.length));
    for (const item of options) console.log("  " + C.green(item.flag.padEnd(maxFlag + 2)) + item.description);
  }
  if (entry.subcommands && !sub) {
    console.log();
    console.log(C.bold("Commands:"));
    const maxName = Math.max(...entry.subcommands.map((item) => item.name.length));
    for (const item of entry.subcommands) {
      const marker = item === sub ? C.bold(" ") : " ";
      console.log(marker + C.green(item.name.padEnd(maxName + 2)) + item.description);
    }
    if (entry.filters) {
      console.log();
      console.log(C.bold("Filters: ") + C.dim(entry.filters));
    }
  }
  if (sub) {
    console.log();
    const { schemaForSubcommand } = await import("./command-schemas.js");
    // 只有真正发布了 schema 的入口才给出这条指引：指向不存在的 schema 会让 Agent
    // 多走一次失败调用，再退回试错式探索。
    if (schemaForSubcommand(entry.name, sub.name.split(" ")[0])) {
      console.log(C.gray(`Input contract: zy-mail schema ${entry.name} ${sub.name.split(" ")[0]}`));
    } else {
      console.log(C.gray("Input contract: 该入口未发布 JSON Schema；请按上面的 Usage 使用"));
    }
  }
  console.log();
}

/**
 * Scoped, machine-readable help.
 *
 * `zy-mail help --agent-json` used to return all 49 top-level commands
 * (~14 KB) no matter what was asked, and `<command> --help --agent-json`
 * printed coloured text. Both forced an extra round trip before an Agent could
 * learn the flags of the command it was already invoking.
 */
export async function machineHelp(name, subcommand = null) {
  const entry = getCommand(name);
  if (!entry) {
    return { ready: false, error: "command is not introspectable", available: commandNames() };
  }
  const sub = matchingSubcommand(entry, subcommand);
  if (subcommand && !sub) {
    return {
      ready: false,
      error: "subcommand is not available",
      command: entry.name,
      requested_subcommand: subcommand,
      available: (entry.subcommands || []).map((item) => item.name),
    };
  }
  const { schemaForCommand, schemaForSubcommand } = await import("./command-schemas.js");
  const schemaNames = sub ? [] : schemaForCommand(entry.name)?.available ?? [];
  const schemaName = sub ? sub.name.split(" ")[0] : schemaNames.length === 1 ? schemaNames[0] : null;
  const { input_schema: inputSchema, examples } = schemaName
    ? schemaForSubcommand(entry.name, schemaName) ?? {}
    : {};
  const options = optionsForHelp(entry, sub);
  const optionFlags = new Set(options.map(({ flag }) => flag.split(" ")[0]));
  const conditionalEffects = Object.fromEntries(Object.entries(entry.flagSideEffectClass ?? {})
    .filter(([flag]) => !sub || optionFlags.has(flag)));
  return {
    ready: true,
    command: entry.name,
    // `help` already carries this text for a scoped request (`help: sub.description`
    // below), so repeating it under a second key cost 124 B in every scoped
    // payload without adding a fact. The 4096-byte scoped-help ceiling is a
    // token budget, and duplicated bytes in it are paid by every disambiguation.
    ...(sub ? { subcommand: sub.name } : {}),
    group: entry.group,
    description: entry.description,
    help: sub ? sub.description : helpText(entry),
    usage: sub
      ? `zy-mail ${entry.name} ${sub.name}`
      : `zy-mail ${entry.name}${entry.options?.length ? " [options]" : ""}${entry.subcommands ? " <command>" : ""}`,
    options: options.map(({ flag, description: text }) => ({ flag, description: text })),
    // A scoped request already picked its subcommand, so the sibling list is
    // navigation, not content: names are enough to name a usable alternative,
    // and their descriptions were ~1 KB of the 4 KB scoped budget repeated in
    // every one of the ~55 scoped payloads. The group-level help keeps them.
    subcommands: (entry.subcommands || []).map((item) => (sub
      ? { name: item.name }
      : { name: item.name, description: item.description })),
    ...(entry.filters && !sub ? { filters: entry.filters } : {}),
    side_effect_class: (sub && entry.subcommandSideEffectClass?.[sub.name.split(" ")[0]]) ?? entry.sideEffectClass,
    ...(Object.keys(conditionalEffects).length ? { flag_side_effect_class: conditionalEffects } : {}),
    supports_agent_json: sub?.supportsAgentJson ?? entry.supportsAgentJson,
    deprecated_options: entry.deprecatedOptions || [],
    // The scoped payload carries the shape of the command, not the contract
    // for its input. `zy-mail schema <command> <subcommand>` publishes exactly
    // that contract, and it is smaller than the help that used to inline it
    // (16,646 B of help against 3,587 B of schema for `knowledge write`). An
    // Agent that needs field names asks for them once; one that only needs the
    // flags never pays for them.
    schema_available: Boolean(inputSchema || schemaNames.length),
    ...(schemaNames.length ? { available_schemas: schemaNames } : {}),
    ...(inputSchema && rawArgv.includes("--with-schema") ? { input_schema: inputSchema } : {}),
    ...(inputSchema ? { input_schema_command: `zy-mail schema ${entry.name} ${schemaName} --agent-json` } : {}),
    ...(examples?.length ? { examples } : {}),
  };
}

export async function showHelp(name, subcommand = null) {
  if (agentJson) {
    const payload = await machineHelp(name, subcommand);
    const result = payload.ready
      ? createAgentResult({
        command: "help",
        code: "HELP_READY",
        message: "Help is ready",
        data: { help: payload },
        sideEffects: { localRead: true },
        retryable: false,
      })
      : createAgentResult({
        command: "help",
        status: "failed",
        code: "HELP_UNAVAILABLE",
        message: payload.error,
        data: { help: payload },
        sideEffects: { localRead: true },
        retryable: false,
        nextAction: { code: "LIST_COMMANDS", command: "zy-mail help" },
      });
    writeAgentResult(result, { exitCode: payload.ready ? 0 : 1 });
    return result;
  }
  await showCommandHelp(name, subcommand);
  return null;
}

export function help() {
  console.log();
  console.log(C.bold("zy-mail") + " v" + PKG_VERSION + C.dim(" — 邮件自动化"));
  console.log(C.gray("Usage: zy-mail <command> [options]"));
  for (const { key, label, icon } of GROUPS) {
    const entries = COMMAND_CATALOG.filter((entry) => entry.group === key);
    if (!entries.length) continue;
    console.log();
    console.log(C.bold(C.yellow(`${icon} ${label}`)));
    const maxName = Math.max(...entries.map((entry) => entry.name.length));
    for (const entry of entries) console.log("  " + C.cyan(entry.name.padEnd(maxName + 2)) + C.dim(entry.description));
  }
  console.log();
  console.log(C.bold(C.yellow("◇ 其他")));
  const misc = [["setup", "初始化配置目录"], ["help [cmd]", "显示帮助"], ["version", "显示版本"]];
  const maxMisc = Math.max(...misc.map(([name]) => name.length));
  for (const [name, description] of misc) console.log("  " + C.cyan(name.padEnd(maxMisc + 2)) + C.dim(description));
  console.log();
  console.log(C.gray("Run 'zy-mail help <command>' for details."));
  console.log();
}
