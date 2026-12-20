#!/usr/bin/env node
/**
 * check-imports.js — full-repository Clean Architecture dependency gate.
 *
 * Builds a static ESM dependency graph across the whole repository
 * (import/export ... from, literal dynamic imports, require) and enforces
 * the §2.1 matrix in
 * docs/plans/2026-12-19-mail-brand-architecture-convergence-plan.md.
 *
 * Usage: node scripts/check-imports.js [--root <dir>] [--json]
 */
import { resolve } from "node:path";
import { analyzeDependencyGraph, DEFAULT_ROOT, formatReport } from "./lib/architecture-gate.js";

function usage() {
  return [
    "Usage: node scripts/check-imports.js [--root <dir>] [--json]",
    "",
    "Checks the full-repository ESM dependency graph against the Clean Architecture matrix.",
    "Exit code 0 means zero violations; 1 means the gate rejected the tree.",
  ].join("\n");
}

function parseArguments(argv) {
  const options = { root: DEFAULT_ROOT, json: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--json") options.json = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--root") {
      const value = argv[index + 1];
      if (!value) throw new Error("--root needs a directory");
      options.root = resolve(value);
      index += 1;
    } else if (argument.startsWith("--root=")) {
      const value = argument.slice("--root=".length);
      if (!value) throw new Error("--root needs a directory");
      options.root = resolve(value);
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return options;
}

let options;
try {
  options = parseArguments(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error.message}\n${usage()}\n`);
  process.exit(2);
}

if (options.help) {
  process.stdout.write(`${usage()}\n`);
  process.exit(0);
}

try {
  const result = analyzeDependencyGraph({ root: options.root });
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ ok: result.ok, root: result.root, stats: result.stats, violations: result.violations }, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write(`${formatReport(result)}\n`);
  } else {
    process.stderr.write(`${formatReport(result)}\n`);
  }
  process.exitCode = result.ok ? 0 : 1;
} catch (error) {
  process.stderr.write(`check-imports failed to scan ${options.root}: ${error?.stack ?? error}\n`);
  process.exitCode = 1;
}
