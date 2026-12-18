#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { runSourceSamples } from "./verify-upgrade-matrix.js";

const { samples, context, resultPath } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const results = await runSourceSamples({ samples, context });
writeFileSync(resultPath, JSON.stringify(results, null, 2));
console.log(`${results.filter(row => row.ok).length}/${samples.length} source routes passed`);
// Case failures are records, never erased by an early process exit.
// The parent checks every record against the frozen denominator.
