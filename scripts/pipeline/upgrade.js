#!/usr/bin/env node
import { runUpgradeCommand } from "../../src/upgrade/command.js";

const result = await runUpgradeCommand(process.argv.slice(2));
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exitCode = result.exit_code;
