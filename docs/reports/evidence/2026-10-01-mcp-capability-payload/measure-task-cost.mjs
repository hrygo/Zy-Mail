#!/usr/bin/env node
/**
 * Reproduce the task-shaped comparison in README.md.
 *
 * Comparing the MCP payload against the CLI index alone answers a question
 * nobody asked. The CLI publishes an index and fetches schemas on demand, so
 * its real cost per task sits between the index and every schema at once —
 * and the difference between those two bounds is most of the apparent gap.
 * A task list is the only way to see where a run actually lands.
 *
 * The task shapes are the ones the Skill routes to, not a benchmark: what
 * matters is that they span one schema to four, because that spread is the
 * finding.
 */
import { measureCliCapabilityPayload, measureMcpCapabilityPayload } from "../../../../scripts/agent-eval/capability-payload.js";

const cli = measureCliCapabilityPayload();
const mcp = measureMcpCapabilityPayload({ profile: "full" });
const byName = new Map(cli.per_schema.map((schema) => [schema.entry, schema.bytes]));
const cost = (names) => cli.bytes + names.reduce((sum, name) => sum + (byName.get(name) ?? 0), 0);

const TASKS = {
  "search and read one message": ["query search", "query show"],
  "draft and send with attachment": ["draft prepare", "draft preview", "draft send", "query contacts"],
  "stats and action items": ["query stats", "query actions"],
  "read knowledge and record one": ["knowledge find", "knowledge create", "knowledge revise"],
  "delivery status and recovery": ["query delivery"],
};

console.log(`CLI floor (index only)     ${String(cli.bytes).padStart(6)} B`);
console.log(`CLI ceiling (all schemas)  ${String(cli.max_bytes).padStart(6)} B`);
console.log(`MCP full (pushed up front) ${String(mcp.bytes).padStart(6)} B\n`);

const rows = Object.entries(TASKS).map(([task, names]) => {
  const bytes = cost(names);
  return { task, schemas: names.length, bytes, ratio: mcp.bytes / bytes };
});
for (const row of rows) {
  console.log(
    `${row.task.padEnd(32)} ${String(row.schemas).padStart(2)} schemas  CLI ${String(row.bytes).padStart(6)} B   MCP ${row.ratio.toFixed(1)}x`,
  );
}

const mean = rows.reduce((sum, row) => sum + row.bytes, 0) / rows.length;
console.log(`\nmean ${Math.round(mean)} B -> MCP is ${(mcp.bytes / mean).toFixed(1)}x a realistic CLI run`);
console.log("against the index alone it would be", `${(mcp.bytes / cli.bytes).toFixed(1)}x, which is the number that overstates it`);
