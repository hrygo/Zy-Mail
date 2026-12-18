#!/usr/bin/env node
/**
 * What each entry costs before it can do anything, on the same terms.
 *
 * Every comparison so far has mixed terms: an incremental CLI schema against
 * MCP's whole pushed surface, or MCP's payload against the CLI index without
 * the Skill both entries require. The Skill is read on every run, so it is
 * part of the floor, not an extra.
 *
 * Two numbers per entry, and the second is the one that decides:
 *   floor  — what the host pushes and the agent must read before its first
 *            action: the always-loaded Skill, plus the tool surface or index.
 *   typical— floor plus the schemas one real task pulls.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { measureCliCapabilityPayload, measureMcpCapabilityPayload } from "../../../../scripts/agent-eval/capability-payload.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const wire = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
const fileBytes = (path) => readFileSync(path).length;

const bundle = (dir) => {
  const skill = fileBytes(join(ROOT, dir, "SKILL.md"));
  const references = readdirSync(join(ROOT, dir, "references"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => ({ name, bytes: fileBytes(join(ROOT, dir, "references", name)) }));
  const onDisk = [skill, ...references.map((r) => r.bytes)].reduce((a, b) => a + b, 0)
    + readdirSync(join(ROOT, dir)).filter((n) => statSync(join(ROOT, dir, n)).isDirectory())
      .reduce((sum, sub) => sum + walkBytes(join(ROOT, dir, sub)), 0);
  references.sort((a, b) => b.bytes - a.bytes);
  return { skill, onDisk, references };
};

function walkBytes(dir) {
  return readdirSync(dir).reduce((sum, name) => {
    const full = join(dir, name);
    return sum + (statSync(full).isDirectory() ? walkBytes(full) : fileBytes(full));
  }, 0);
}

const cli = measureCliCapabilityPayload();
const mcp = measureMcpCapabilityPayload({ profile: "full" });
const cliProfile = bundle("skill");
const mcpProfile = bundle("skill-mcp");
const byName = new Map(cli.per_schema.map((s) => [s.entry, s.bytes]));

const TASKS = {
  "delivery status": ["query delivery"],
  "stats and actions": ["query stats", "query actions"],
  "search and read": ["query search", "query show"],
  "draft and send": ["draft prepare", "draft preview", "draft send", "query contacts"],
  "knowledge round trip": ["knowledge find", "knowledge create", "knowledge revise"],
};

const cliFloor = cliProfile.skill + cli.bytes;
const mcpFloor = mcpProfile.skill + mcp.bytes;

console.log("ALWAYS READ (before the first action)\n");
console.log(`  CLI  SKILL.md ${String(cliProfile.skill).padStart(6)} + index ${String(cli.bytes).padStart(5)} = ${String(cliFloor).padStart(6)} B`);
console.log(`  MCP  SKILL.md ${String(mcpProfile.skill).padStart(6)} + tools ${String(mcp.bytes).padStart(5)} = ${String(mcpFloor).padStart(6)} B`);
console.log(`\n  MCP/CLI floor ratio: ${(mcpFloor / cliFloor).toFixed(1)}x\n`);

console.log("PLUS THE SCHEMAS ONE TASK PULLS\n");
const rows = [];
for (const [task, names] of Object.entries(TASKS)) {
  const extra = names.reduce((sum, n) => sum + (byName.get(n) ?? 0), 0);
  const c = cliFloor + extra;
  const m = mcpFloor;
  rows.push({ task, extra, cli: c, mcp: m, ratio: m / c });
  console.log(`  ${task.padEnd(20)} +${String(extra).padStart(5)} B   CLI ${String(c).padStart(6)}   MCP ${String(m).padStart(6)}   ${(m / c).toFixed(1)}x`);
}
const mean = rows.reduce((s, r) => s + r.cli, 0) / rows.length;
console.log(`\n  mean CLI ${Math.round(mean)} B   MCP ${mcpFloor} B   ratio ${(mcpFloor / mean).toFixed(1)}x`);

console.log("\nSKILL.md PAYLOAD (always read, both entries)\n");
console.log(`  cli   ${String(cliProfile.skill).padStart(6)} B    whole bundle on disk ${String(cliProfile.onDisk).padStart(6)} B`);
console.log(`  mcp   ${String(mcpProfile.skill).padStart(6)} B    whole bundle on disk ${String(mcpProfile.onDisk).padStart(6)} B`);
console.log(`  difference: ${cliProfile.skill - mcpProfile.skill} B (${(((cliProfile.skill - mcpProfile.skill) / mcpProfile.skill) * 100).toFixed(1)}%)`);
console.log("\n  largest references, cli profile:");
for (const r of cliProfile.references.slice(0, 4)) console.log(`    ${r.name.padEnd(40)} ${r.bytes} B`);
