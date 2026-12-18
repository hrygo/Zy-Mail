#!/usr/bin/env node
import { runMigrationCommand } from "../../src/migration-v2/command.js";

const result = await runMigrationCommand(process.argv.slice(2));
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exitCode = result.status === "ready" ? 0 : result.status === "blocked" ? 2 : 1;
