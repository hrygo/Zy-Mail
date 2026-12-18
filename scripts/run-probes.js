#!/usr/bin/env node
/**
 * Run every acceptance probe and report one verdict.
 *
 * The probes are the evidence behind the capability matrix and the paired
 * efficiency matrix, so they are gated rather than run by hand: a probe that
 * only fails when someone remembers it is a probe that has already drifted.
 * They lived outside the repository until recently, which is exactly how three
 * separate drifts between the argv stub and the product went unnoticed -- each
 * one stopped a goal at an early guard, so the argv after it was never audited
 * while the report still read clean.
 *
 * Every probe is an independent script that exits non-zero on failure, so this
 * runs all of them even after one fails. Stopping at the first would hide the
 * rest, and the point of the run is to say how much of the surface still holds.
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { runProbes } from "./lib/probe-runner.js";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const probeDir = join(projectRoot, "scripts", "probes");
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await runProbes({ probeDir, cwd: projectRoot });
    if (result.failures.length > 0) process.exitCode = 1;
  } catch (error) {
    console.error(error?.stack || error);
    process.exitCode = 1;
  }
}
