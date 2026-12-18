import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runTasks } from "./task-runner.js";

export const DEFAULT_PROBE_WORKERS = 4;

function outputTail(path) {
  try {
    return readFileSync(path, "utf8").trimEnd().split("\n").filter(Boolean).slice(-12);
  } catch {
    return ["(probe output unavailable)"];
  }
}

/**
 * Run every independent acceptance probe with one bounded process pool.
 * Probe order and all failures are retained; a later probe never masks an
 * earlier non-zero exit.
 */
export async function runProbes({
  probeDir,
  cwd = process.cwd(),
  concurrency = Number(process.env.ZYMAIL_PROBE_WORKERS ?? DEFAULT_PROBE_WORKERS),
  run = runTasks,
  env = process.env,
  log = console.log,
  error = console.error,
} = {}) {
  const probes = readdirSync(probeDir)
    .filter((name) => name.startsWith("probe-") && name.endsWith(".mjs"))
    .sort();
  if (probes.length === 0) throw new Error("no probes found in scripts/probes");

  const evidence = mkdtempSync(join(tmpdir(), "zymail-probes-"));
  const started = Date.now();
  try {
    const tasks = probes.map((name) => ({
      name,
      command: process.execPath,
      args: [join(probeDir, name)],
      cwd,
    }));
    const results = await run(tasks, {
      output: evidence, concurrency, isolated: true, env, log: () => {},
    });
    const failures = [];
    for (const [index, result] of results.entries()) {
      const name = probes[index];
      const label = `[${index + 1}/${probes.length}] ${name}`;
      const lines = outputTail(result.log_path);
      if (result.exit_code === 0) {
        log(`ok   ${label} — ${lines.at(-1) || "(no output)"}`);
      } else {
        failures.push(name);
        log(`FAIL ${label}`);
        log(lines.map((line) => `       ${line}`).join("\n"));
      }
    }
    const duration_s = (Date.now() - started) / 1000;
    if (failures.length > 0) {
      error(`\n${failures.length}/${probes.length} probes failed in ${duration_s.toFixed(1)}s: ${failures.join(", ")}`);
    } else {
      log(`\n${probes.length}/${probes.length} probes passed in ${duration_s.toFixed(1)}s`);
    }
    return { failures, duration_s, probes };
  } finally {
    rmSync(evidence, { recursive: true, force: true });
  }
}
