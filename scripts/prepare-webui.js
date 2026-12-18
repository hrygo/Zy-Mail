#!/usr/bin/env node
/**
 * `prepare` / `prepack` entry point for the WebUI bundle.
 *
 * npm runs `prepare` for `npm pack` on every supported npm release, including
 * the ones that accept `--ignore-scripts`. That is fine in a source checkout
 * and wrong everywhere else: a tarball install, an upgrade verification copy,
 * or any tree that only carries runtime files has no `webui/vite.config.ts`,
 * and the build then fails on a missing config and takes the caller down with
 * it even though the archive already contains `webui/dist`.
 *
 * Decide from what is actually present: rebuild when the sources are here,
 * keep the bundled bundle when they are not.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { safeSpawnSync } from "../src/install/process.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = join(ROOT, "webui", "vite.config.ts");

if (!existsSync(CONFIG)) {
  // `npm pack --json` owns stdout; a note here would corrupt its document.
  process.stderr.write("prepare-webui: webui sources are absent, keeping the bundled webui/dist\n");
  process.exit(0);
}

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const result = safeSpawnSync(npm, ["run", "webui:build"], {
  cwd: ROOT,
  stdio: "inherit",
  // The artifact must be a production build no matter which process is packing.
  env: { ...process.env, NODE_ENV: "production" },
});
if (result.status !== 0) {
  console.error(`prepare-webui: webui:build exited ${result.status ?? "unknown"}`);
}
process.exit(result.status ?? 1);
