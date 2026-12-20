/**
 * Side-effect declaration derived from the command catalog (single source of
 * truth). Kept separate from the router so commands and the envelope writer
 * share one derivation.
 */
import { COMMANDS } from "./command-catalog.js";
import { actualSideEffects } from "./presenter.js";

export function commandSupportsDryRun(name) {
  return Boolean(COMMANDS[name]?.options?.some((item) => item.flag === "--dry-run"));
}

export function declaredSideEffectClasses(entry, invocationArgs, subcommand) {
  const overrides = entry.subcommandSideEffectClass;
  const override = overrides && Object.hasOwn(overrides, subcommand) ? overrides[subcommand] : undefined;
  const classes = new Set(override ?? entry.sideEffectClass ?? []);
  for (const [flag, added] of Object.entries(entry.flagSideEffectClass ?? {})) {
    if (invocationArgs.some((argument) => argument === flag || argument.startsWith(`${flag}=`))) {
      for (const effectClass of added) classes.add(effectClass);
    }
  }
  return classes;
}

/**
 * Derive the effects of *this* invocation from the command catalog.
 *
 * The catalog is the only place a command's effects are written down. An
 * earlier version kept three hand-maintained sets here, which drifted: `mail
 * context` was reported as a local write because the command had once been in
 * a list, not because reading a mail writes anything.
 *
 * Subcommand overrides win over the command default, flag rules add to the
 * result, and a documented `--dry-run` removes the writes it promises not to
 * perform.
 */
export function invocationSideEffects(name, invocationArgs) {
  const entry = COMMANDS[name];
  if (!entry) throw new Error(`side effects are not declared for command: ${name}`);
  const subcommand = invocationArgs.find((argument) => !argument.startsWith("-"));
  const classes = declaredSideEffectClasses(entry, invocationArgs, subcommand);
  if (invocationArgs.includes("--dry-run") && commandSupportsDryRun(name)) {
    // Thread planning writes a durable audit even when it does not change DB rows.
    if (name !== "sync-threads" && name !== "backfill-threads") classes.delete("WRITE_LOCAL");
    classes.delete("WRITE_REMOTE");
  }
  return actualSideEffects([...classes]);
}
