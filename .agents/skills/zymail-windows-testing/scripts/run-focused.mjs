#!/usr/bin/env node
import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runTasks } from "../../../../scripts/lib/task-runner.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const defaults = ["test/install-windows.test.js", "test/install-service.test.js"];
const args = process.argv.slice(2);

if (args.includes("--help")) {
  console.log("Usage: node .agents/skills/zymail-windows-testing/scripts/run-focused.mjs [test/<name>.test.js ...]");
} else {
  const files = args.length ? args.map((arg) => arg.replaceAll("\\", "/")) : defaults;
  const invalid = files.find((file) => !/^test\/[A-Za-z0-9._-]+\.test\.js$/.test(file)
    || file === "test/release-package.test.js"
    || !existsSync(join(root, file)) || !statSync(join(root, file)).isFile());
  if (invalid || new Set(files).size !== files.length) {
    console.error("Specify distinct existing test/<name>.test.js files; release-package.test.js requires the release workflow.");
    process.exitCode = 2;
  } else {
    const output = mkdtempSync(join(tmpdir(), "zymail-windows-focused-"));
    const tasks = files.map((file) => ({
      name: file,
      command: process.execPath,
      cwd: root,
      args: ["--test", "--test-reporter=tap", "--experimental-test-module-mocks", file],
    }));
    const results = await runTasks(tasks, { output, concurrency: 2, isolated: true });
    const failures = results.filter((result) => result.exit_code !== 0);
    writeFileSync(join(output, "results.json"), `${JSON.stringify({
      platform: process.platform, arch: process.arch, node: process.version, results,
    }, null, 2)}\n`);
    console.log(`Focused tests: ${results.length - failures.length}/${results.length} passed; evidence: ${output}`);
    process.exitCode = failures.length ? 1 : 0;
  }
}
