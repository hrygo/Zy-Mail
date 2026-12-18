#!/usr/bin/env node
import { resolve } from "node:path";

import { assertReleaseDirectory } from "../src/release/artifacts.js";

const args = process.argv.slice(2);
const distIndex = args.indexOf("--dist");
const distArgument = distIndex >= 0 ? args[distIndex + 1] : "dist";
if (!distArgument || distArgument.startsWith("--")) throw new Error("RELEASE_BOUNDARY_FAILED: --dist requires a directory");
const distDir = resolve(distArgument);
const checked = assertReleaseDirectory({ distDir });
if (args.includes("--json")) console.log(JSON.stringify(checked, null, 2));
else if (args.includes("--list")) for (const file of checked.files) console.log(file);
else console.log("release artifact boundary verified");
