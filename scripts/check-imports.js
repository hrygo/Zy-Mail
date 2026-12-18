#!/usr/bin/env node
/**
 * check-imports.js — Smoke test module imports for core modules.
 */

const modules = [
  { name: "constants", path: "../src/constants.js" },
  { name: "config", path: "../src/config.js" },
  { name: "db", path: "../src/db/index.js" },
  { name: "paths", path: "../src/paths.js" },
  { name: "credentials", path: "../src/auth/credentials.js" },
];

const G = "\x1b[32m";
const RED = "\x1b[31m";
const R = "\x1b[0m";

let failed = false;

for (const mod of modules) {
  try {
    await import(mod.path);
    console.log(`    ${G}●${R} ${mod.name}`);
  } catch (err) {
    console.error(`    ${RED}✗${R} ${mod.name}: ${err.message}`);
    failed = true;
  }
}

if (failed) {
  console.error(`\n  ${RED}Import checks failed${R}\n`);
  process.exit(1);
} else {
  console.log(`  ${G}✔${R} All imports OK`);
}
