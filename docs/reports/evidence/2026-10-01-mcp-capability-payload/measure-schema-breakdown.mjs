#!/usr/bin/env node
/**
 * Reproduce the byte breakdown quoted in README.md.
 *
 * `measureMcpCapabilityPayload` reports the total an MCP host is pushed. That
 * total alone cannot say whether adding a capability is affordable: the cost
 * per tool is what decides it, and most of that cost is a schema every tool
 * shares. This prints the three parts the total is made of.
 */
import { createMcpTools } from "../../../../src/mcp/tools.js";
import { toolOutputSchema } from "../../../../src/mcp/output-schema.js";

/**
 * Both serializations are reported, and the reason matters.
 *
 * The MCP SDK puts `tools/list` on the wire as compact JSON-RPC, so compact
 * is what a host actually receives and what the transport costs. Pretty
 * printing is what a host may render into the model's context. Which one
 * governs the token bill depends on the host, so the honest figure is the
 * range between them — and any single number quoted without saying which
 * form it was will be wrong by the ratio between them.
 */
const pretty = (value) => Buffer.byteLength(`${JSON.stringify(value, null, 2)}\n`, "utf8");
const compact = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");
const size = compact;
const shared = size(toolOutputSchema());
const { tools } = createMcpTools({ runtime: null, actor: "measurement", profile: "full" });

let input = 0;
let described = 0;
for (const tool of tools) {
  input += size(tool.inputSchema);
  described += size({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    annotations: tool.annotations,
  });
}

const repeated = shared * tools.length;
const total = input + repeated + described;
const pct = (part) => `${Math.round((part / total) * 100)}%`;

const payload = (format) => Buffer.byteLength(JSON.stringify({
  tools: tools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: toolOutputSchema(),
    annotations: tool.annotations,
  })),
}, null, format), "utf8");

console.log(`tools                     ${tools.length}`);
console.log(`payload  compact ${payload()} B   pretty ${payload(2)} B`);
console.log(`shared outputSchema       ${shared} B each, ${repeated} B total  (${pct(repeated)})`);
console.log(`inputSchema (all)         ${input} B  (${pct(input)})`);
console.log(`name+title+description    ${described} B  (${pct(described)})`);
console.log(`\nshared once instead of per tool: ${total - repeated + shared} B, saving ${repeated - shared} B (compact)`);

console.log("\nenvelope fields, largest first:");
for (const [name, schema] of Object.entries(toolOutputSchema().properties ?? {}).sort(
  (a, b) => size(b[1]) - size(a[1]),
)) {
  console.log(`  ${name.padEnd(20)} ${size(schema)} B`);
}
