/**
 * Run two variants as an interleaved, order-reversed paired matrix.
 *
 * `skill_ab` changes the Skill bundle; `product_ab` changes the product tree.
 * Both hold the entry fixed, because there is only one: the comparison axis is
 * the artifact under test, never the transport.
 *
 * The directory is the experiment, not a scratch folder. A run refuses to
 * start until the model, reasoning effort, condition, case set, price card and
 * input hashes are frozen into `manifest.json`; it refuses to reuse an
 * existing directory unless `--resume` is explicit. Every run has a unique id
 * derived from the plan, and both the plan and the row index are written
 * atomically after each step so an interrupted matrix remains auditable.
 *
 * Everything is sequential on purpose. Parallel pairs would reintroduce the
 * machine-load and cache confound this harness exists to remove.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import {
  assertLaneIsolation,
  assertRequiredModel,
  buildIsolatedCodexHome,
  createCodexExecRunner,
} from "./codex-exec-runner.js";
import { AGENT_TRACE_CASES, CASE_CAPABILITIES, runAgentTraceEval } from "../run-agent-trace-eval.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const ALL_CASE_IDS = AGENT_TRACE_CASES.map((item) => item.case_id);

function usage() {
  return [
    "usage: run-paired-matrix.js --out-dir DIR --old-skill OLD/SKILL.md",
    "  --model ID --effort low|medium|high --condition cold_start|hot_run|failure_recovery",
    "  [--profile cli]",
    "  [--experiment-kind skill_ab|product_ab]",
    "  [--baseline-root DIR]",
    "  [--repeats 20] [--warmup 1] [--cases a,b] [--resume] [--concurrency 1..16]",
    "  [--screening]",
    "  [--price-uncached-input N --price-cached-input N --price-output N]",
    "",
    "Acceptance mode is the default and requires a complete price card.",
    "Screening must be explicit, uses at least three pairs, and is never a final verdict.",
  ].join("\n");
}

function takeValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parseCount(value, flag, { min, max }) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${flag} must be an integer between ${min} and ${max}`);
  }
  return number;
}

function parsePrice(value, flag) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`${flag} must be a non-negative number per million tokens`);
  }
  return number;
}

export function parsePairedMatrixArgs(argv) {
  const options = {
    outDir: null,
    oldSkill: null,
    repeats: 20,
    warmup: 1,
    concurrency: 1,
    effort: null,
    model: null,
    condition: null,
    cases: null,
    resume: false,
    screening: false,
    priceCard: null,
    profile: "cli",
    experimentKind: "skill_ab",
    baselineRoot: null,
  };
  const prices = {};
  const known = new Set([
    "--out-dir", "--old-skill", "--repeats", "--warmup", "--effort", "--model",
    "--condition", "--cases", "--resume", "--price-uncached-input",
    "--concurrency",
    "--price-cached-input", "--price-output", "--screening", "--profile",
    "--experiment-kind",
    "--baseline-root",
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!known.has(flag)) throw new Error(`unknown argument ${flag}`);
    if (flag === "--resume") {
      options.resume = true;
      continue;
    }
    if (flag === "--screening") {
      options.screening = true;
      continue;
    }
    const value = takeValue(argv, index, flag);
    index += 1;
    if (flag === "--out-dir") options.outDir = value;
    else if (flag === "--old-skill") options.oldSkill = value;
    else if (flag === "--repeats") options.repeats = parseCount(value, flag, { min: 3, max: 100 });
    else if (flag === "--warmup") options.warmup = parseCount(value, flag, { min: 0, max: 10 });
    else if (flag === "--concurrency") options.concurrency = parseCount(value, flag, { min: 1, max: 16 });
    else if (flag === "--effort") options.effort = value;
    else if (flag === "--model") options.model = value;
    else if (flag === "--condition") options.condition = value;
    else if (flag === "--profile") options.profile = value;
    else if (flag === "--experiment-kind") options.experimentKind = value;
    else if (flag === "--baseline-root") options.baselineRoot = value;
    else if (flag === "--cases") {
      options.cases = [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))].sort();
    } else if (flag === "--price-uncached-input") prices.uncached = parsePrice(value, flag);
    else if (flag === "--price-cached-input") prices.cached = parsePrice(value, flag);
    else if (flag === "--price-output") prices.output = parsePrice(value, flag);
  }
  if (!options.outDir) throw new Error("--out-dir is required");
  // The product comparison holds the Skill fixed and supplies the current one
  // further down, so demanding --old-skill here rejected the exact invocation
  // product_ab exists to take. Every other kind compares against a named
  // earlier Skill and still has to say which one.
  if (!options.oldSkill && options.experimentKind !== "product_ab") {
    throw new Error("--old-skill is required");
  }
  if (!options.model) throw new Error("--model is required; the host default is not a frozen input");
  if (!options.effort) throw new Error("--effort is required");
  if (!["low", "medium", "high", "xhigh", "max"].includes(options.effort)) {
    throw new Error("--effort must be low, medium, high, xhigh or max");
  }
  if (!["cold_start", "hot_run", "failure_recovery"].includes(options.condition)) {
    throw new Error("--condition must be cold_start, hot_run or failure_recovery");
  }
  if (options.profile !== "cli") {
    throw new Error("--profile must be cli: the MCP entry is gone");
  }
  if (options.experimentKind === "transport_ab") {
    throw new Error("--experiment-kind transport_ab measured the retired second entry; use skill_ab or product_ab");
  }
  if (!["skill_ab", "product_ab"].includes(options.experimentKind)) {
    throw new Error("--experiment-kind must be skill_ab or product_ab");
  }
  if (options.experimentKind === "product_ab") {
    if (!options.baselineRoot) throw new Error("product_ab requires --baseline-root");
    options.baselineRoot = resolve(options.baselineRoot);
    if (!existsSync(join(options.baselineRoot, "bin", "zy-mail.js"))) {
      throw new Error("product_ab baseline root does not contain bin/zy-mail.js");
    }
    // The product comparison holds the Skill fixed. A different --old-skill
    // here would vary two things at once and the row could not be attributed.
    const currentSkill = join(ROOT, "skill", "SKILL.md");
    if (options.oldSkill && resolve(options.oldSkill) !== currentSkill) {
      throw new Error("product_ab compares products, not skills; --old-skill must be the current skill/SKILL.md");
    }
    options.oldSkill = currentSkill;
  } else if (options.baselineRoot) {
    throw new Error("--baseline-root is only valid for product_ab");
  }
  const casesExplicit = Array.isArray(options.cases);
  const cases = options.cases ?? ALL_CASE_IDS;
  if (cases.length === 0) throw new Error("--cases must not be empty");
  const unknownCases = cases.filter((caseId) => !ALL_CASE_IDS.includes(caseId));
  if (unknownCases.length > 0) throw new Error(`unknown cases: ${unknownCases.join(", ")}`);
  // A case that measures a capability only one entry point can express must not
  // be scored under the other one. `replay-with-same-request-id-is-idempotent`
  // requires a send call naming `request_id` and `approval_request_id`;
  // `zymail_send_draft` requires both, while the CLI's `draft send` is
  // `additionalProperties: false` and has neither. Scored under `--profile cli`
  // it could only ever fail, and the failure said nothing about the agent —
  // the run spent 89 rounds and 2.5M tokens discovering the lane had no such
  // command. The declaration turns that into an error before any token is
  // spent.
  const wrongLane = cases.filter((caseId) => {
    const declared = AGENT_TRACE_CASES.find((item) => item.case_id === caseId)?.lane;
    return declared && declared !== options.profile;
  });
  if (wrongLane.length > 0 && casesExplicit) {
    const detail = wrongLane.map((caseId) => {
      const declared = AGENT_TRACE_CASES.find((item) => item.case_id === caseId)?.lane;
      return `${caseId} (needs --profile ${declared}, got ${options.profile})`;
    }).join(", ");
    throw new Error(`case/lane mismatch: ${detail}`);
  }
  // Asking for the whole matrix under one profile is not a mistake, it is the
  // normal invocation, so those cases drop out and are named on stderr rather
  // than aborting the run. They go into the manifest as `skipped_cases`,
  // because a case absent from a report must not be readable as one that
  // passed.
  if (wrongLane.length > 0) {
    for (const caseId of wrongLane) {
      const declared = AGENT_TRACE_CASES.find((item) => item.case_id === caseId)?.lane;
      process.stderr.write(
        `skipping ${caseId}: needs --profile ${declared}, this run is --profile ${options.profile}\n`,
      );
    }
    options.cases = cases.filter((caseId) => !wrongLane.includes(caseId));
    options.skippedCases = wrongLane;
  } else {
  options.cases = cases;
  }
  const priceKeys = Object.keys(prices);
  if (priceKeys.length > 0 && priceKeys.length !== 3) {
    throw new Error("a complete price card requires --price-uncached-input, --price-cached-input and --price-output");
  }
  if (!options.screening && priceKeys.length !== 3) {
    throw new Error("acceptance mode requires a complete price card; use --screening only for a non-final screening");
  }
  if (!options.screening && options.repeats < 20) {
    throw new Error("acceptance mode requires at least 20 paired repetitions");
  }
  options.priceCard = priceKeys.length === 3
    ? {
      uncached_input_per_million: prices.uncached,
      cached_input_per_million: prices.cached,
      output_per_million: prices.output,
    }
    : null;
  return options;
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function walkFiles(root, current = root, files = []) {
  if (!existsSync(current)) return files;
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const path = join(current, entry.name);
    if (entry.isDirectory()) walkFiles(root, path, files);
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

/**
 * Hash an input tree by path and bytes. The hash is an identity for the
 * comparison, not a security claim; it makes "the baseline changed halfway
 * through the matrix" detectable instead of silently measuring two products.
 */
export function hashTree(paths) {
  const roots = (Array.isArray(paths) ? paths : [paths]).map((path) => resolve(path));
  const entries = [];
  for (const root of roots) {
    if (!existsSync(root)) throw new Error(`hashed input does not exist: ${root}`);
    if (statSync(root).isFile()) {
      entries.push([root, sha256File(root)]);
      continue;
    }
    for (const file of walkFiles(root)) {
      entries.push([file, sha256File(file)]);
    }
  }
  entries.sort(([left], [right]) => left.localeCompare(right));
  const hash = createHash("sha256");
  for (const [file, digest] of entries) {
    hash.update(relative(ROOT, file));
    hash.update("\0");
    hash.update(digest);
    hash.update("\0");
  }
  return { sha256: hash.digest("hex"), files: entries.length };
}

function codexVersion(codexPath = "codex") {
  try {
    return execFileSync(codexPath, ["--version"], { encoding: "utf8" }).trim();
  } catch (error) {
    return `unknown: ${String(error?.message || error).slice(0, 160)}`;
  }
}

function gitOutput(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
}

function writeJsonAtomic(path, value) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

function runIdFor(step) {
  const warmup = step.warmup ? `w${step.warmup_index + 1}` : `r${step.repeat}`;
  return [
    step.condition,
    step.capability_id,
    step.case_id,
    step.variant,
    warmup,
  ].join("/");
}

export function firstVariant(caseIndex, repeat) {
  return (caseIndex + repeat) % 2 === 0 ? "old" : "new";
}

// runCase absorbs both a runner that threw and a runner whose output was not a
// usable trace, reporting either as a failed case. Neither produced a
// measurement, so neither may be recorded as a step that ran to a conclusion.
// The usage code is read as well as the violation code: the violation codes are
// the stable signal, but the usage code is what says which failure it was.
const UNUSABLE_STEP_CODES = new Set(["RUNNER_FAILED", "TRACE_INVALID"]);
const EXECUTION_FAILURE_VIOLATIONS = ["runner_failed", "trace_invalid"];

export function planRuns(caseIds, repeats, warmup, {
  condition = "unspecified",
  capabilities = {},
} = {}) {
  const plan = [];
  caseIds.forEach((caseId, caseIndex) => {
    const capabilityId = capabilities[caseId] ?? "unspecified";
    for (let warmupIndex = 0; warmupIndex < warmup; warmupIndex += 1) {
      for (const variant of ["old", "new"]) {
        const step = {
          run_index: plan.length,
          case_id: caseId,
          capability_id: capabilityId,
          condition,
          variant,
          repeat: 0,
          warmup: true,
          warmup_index: warmupIndex,
          first: variant === "old",
          status: "pending",
        };
        step.run_id = runIdFor(step);
        plan.push(step);
      }
    }
    for (let repeat = 1; repeat <= repeats; repeat += 1) {
      const first = firstVariant(caseIndex, repeat);
      for (const variant of first === "old" ? ["old", "new"] : ["new", "old"]) {
        const step = {
          run_index: plan.length,
          case_id: caseId,
          capability_id: capabilityId,
          condition,
          variant,
          repeat,
          warmup: false,
          warmup_index: null,
          first: variant === first,
          status: "pending",
        };
        step.run_id = runIdFor(step);
        plan.push(step);
      }
    }
  });
  return plan;
}

/**
 * The Skill directory a step is measured with.
 *
 * There is one distributed profile, so this is a constant look-up rather than a
 * mapping. It stays a function because a step still has to be handed the Skill
 * that matches the product tree it runs against, and that tree can be a
 * baseline of an older build whose `skill/` differs from this one.
 */
export function skillDirForProfile(_profile, root = ROOT) {
  return join(root, "skill");
}

function skillPathFor(variant, oldSkill, experimentKind, profile) {
  // product_ab holds the Skill fixed, because the only intended difference
  // between its two sides is the product tree. Even held fixed, the Skill has
  // to be the one that matches the product tree the step runs under.
  const dir = skillDirForProfile(profile);
  if (experimentKind === "product_ab") {
    return join(dir, "SKILL.md");
  }
  return variant === "old" ? resolve(oldSkill) : join(dir, "SKILL.md");
}

export function profileForStep(_step, comparison) {
  return comparison.profile;
}

/**
 * The product tree a step runs against. A product A/B points the old side at
 * the frozen baseline checkout and the new side at this checkout; every other
 * experiment kind runs both sides against this checkout, because the thing
 * under test is the Skill or the entry, not the code behind them.
 */
export function repoRootForStep(step, comparison) {
  if (comparison.kind !== "product_ab") return ROOT;
  if (!comparison.baseline_root) {
    throw new Error("product_ab manifest has no baseline_root");
  }
  return step.variant === "old" ? comparison.baseline_root : ROOT;
}

function productRootsFor(root) {
  return [
    join(root, "bin"),
    join(root, "scripts", "pipeline"),
    join(root, "src"),
    join(root, "package.json"),
  ];
}

function gitRevisionFor(root) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function buildManifest(options, plan) {
  const oldSkillRoot = resolve(dirname(options.oldSkill));
  const candidateSkillRoot = skillDirForProfile(options.profile);
  const isProductAb = options.experimentKind === "product_ab";
  const candidateProduct = hashTree(productRootsFor(ROOT));
  // A product A/B freezes two trees, so a baseline edited mid-matrix would
  // otherwise be measured as if it were the state it started in.
  const baselineProduct = isProductAb ? hashTree(productRootsFor(options.baselineRoot)) : null;
  return {
    schema_version: 1,
    created_at: new Date().toISOString(),
    git_head: gitOutput(["rev-parse", "HEAD"]),
    worktree_status_sha256: sha256FileText(gitOutput(["status", "--porcelain=v1", "-z"])),
    worktree_status_entries: gitOutput(["status", "--porcelain=v1"]).split("\n").filter(Boolean).length,
    host: {
      codex_path: "codex",
      codex_version: codexVersion(),
      node_version: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    comparison: {
      kind: options.experimentKind,
      model: options.model,
      reasoning_effort: options.effort,
      condition: options.condition,
      profile: options.profile,
      candidate_skill_root: candidateSkillRoot,
      baseline_profile: null,
      candidate_profile: null,
      baseline_root: isProductAb ? options.baselineRoot : null,
      candidate_root: isProductAb ? ROOT : null,
      mode: options.screening ? "screening" : "acceptance",
      repeats: options.repeats,
      warmup: options.warmup,
      // Recorded because it changes what the run measures. `elapsed_ms` is
      // child wall-clock, so overlapping units contend for the machine and the
      // machine-time figures stop describing the product. A reader comparing two
      // matrices has to be able to see that one of them ran four units at once.
      concurrency: options.concurrency,
      cases: options.cases,
      // Cases this run could not execute because they need another entry
      // profile. Recorded next to the ones it did run so that a case absent
      // from a report cannot be read as a case that passed.
      skipped_cases: options.skippedCases ?? [],
      price_card: options.priceCard,
    },
    hashes: {
      old_skill: hashTree(oldSkillRoot),
      candidate_skill: hashTree(candidateSkillRoot),
      ...(isProductAb
        ? { baseline_product: baselineProduct, candidate_product: candidateProduct }
        : { product: candidateProduct }),
      harness: hashTree([
        join(ROOT, "scripts", "agent-eval"),
        join(ROOT, "scripts", "run-agent-trace-eval.js"),
      ]),
      cases: hashTree(join(ROOT, "scripts", "run-agent-trace-eval.js")),
    },
    revisions: {
      candidate_root: gitRevisionFor(ROOT),
      baseline_root: isProductAb ? gitRevisionFor(options.baselineRoot) : null,
    },
    planned_runs: plan.length,
  };
}

function sha256FileText(text) {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Compare the hashes a manifest froze against the hashes measured now.
 *
 * Returns which keys changed and which are missing, rather than throwing on
 * the first difference: a resume that trips over an absent key by reading
 * `current[key].sha256` on `undefined` reports a TypeError instead of the
 * real problem, which is how the product_ab candidate/baseline key mismatch
 * stayed invisible.
 */
export function compareFrozenHashes(expected, actual, keys) {
  const changed = [];
  const missing = [];
  for (const key of keys) {
    const frozen = expected?.[key]?.sha256;
    const measured = actual?.[key]?.sha256;
    if (frozen === undefined || measured === undefined) {
      missing.push(key);
    } else if (frozen !== measured) {
      changed.push(key);
    }
  }
  return { ok: changed.length === 0 && missing.length === 0, changed, missing };
}

/**
 * Hash every input the plan depends on, under the same key names the manifest
 * used. A product A/B freezes two trees and must keep them apart; every other
 * kind runs both arms against one tree. Building the current hashes with the
 * same names as `buildManifest` is the whole point: the two were written
 * independently and drifted.
 */
function currentFrozenHashes(manifest) {
  const comparison = manifest.comparison;
  const isProductAb = comparison.kind === "product_ab";
  return {
    old_skill: hashTree(dirname(resolve(comparison.old_skill))),
    candidate_skill: hashTree(comparison.candidate_skill_root),
    ...(isProductAb
      ? {
        // Both names, exactly as `buildManifest` writes them.
        baseline_product: hashTree(productRootsFor(comparison.baseline_root)),
        candidate_product: hashTree(productRootsFor(ROOT)),
      }
      : { product: hashTree(productRootsFor(ROOT)) }),
    harness: hashTree([
      join(ROOT, "scripts", "agent-eval"),
      join(ROOT, "scripts", "run-agent-trace-eval.js"),
    ]),
    cases: hashTree(join(ROOT, "scripts", "run-agent-trace-eval.js")),
  };
}

function frozenHashKeys(manifest) {
  return manifest.comparison.kind === "product_ab"
    ? ["old_skill", "candidate_skill", "baseline_product", "candidate_product", "harness", "cases"]
    : ["old_skill", "candidate_skill", "product", "harness", "cases"];
}

function assertInputsUnchanged(manifest, phase = "resume") {
  const isProductAb = manifest.comparison.kind === "product_ab";
  const result = compareFrozenHashes(
    manifest.hashes,
    currentFrozenHashes(manifest),
    frozenHashKeys(manifest),
  );
  if (!result.ok) {
    const detail = [
      result.changed.length ? `changed: ${result.changed.join(", ")}` : null,
      result.missing.length ? `missing: ${result.missing.join(", ")}` : null,
    ].filter(Boolean).join("; ");
    throw new Error(
      `frozen inputs no longer match the manifest at ${phase} (${detail})`,
    );
  }
  return isProductAb;
}

function ensureOutputDirectory(options) {
  const outDir = resolve(options.outDir);
  if (existsSync(outDir)) {
    if (!options.resume) throw new Error(`output directory already exists: ${outDir}`);
    return outDir;
  }
  mkdirSync(dirname(outDir), { recursive: true });
  mkdirSync(outDir);
  return outDir;
}

function loadOrCreateExperiment(options) {
  const outDir = ensureOutputDirectory(options);
  const planPath = join(outDir, "plan.json");
  const manifestPath = join(outDir, "manifest.json");
  const runsPath = join(outDir, "runs.json");
  if (options.resume) {
    if (!existsSync(planPath) || !existsSync(manifestPath) || !existsSync(runsPath)) {
      throw new Error("--resume requires plan.json, manifest.json and runs.json");
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const frozen = manifest.comparison;
    if (
      frozen.model !== options.model
      || frozen.reasoning_effort !== options.effort
      || frozen.condition !== options.condition
      || frozen.profile !== options.profile
      || frozen.kind !== options.experimentKind
      || (frozen.baseline_root ?? null) !== (options.baselineRoot ?? null)
      || frozen.mode !== (options.screening ? "screening" : "acceptance")
      || frozen.repeats !== options.repeats
      || frozen.warmup !== options.warmup
      || JSON.stringify(frozen.cases) !== JSON.stringify(options.cases)
      || JSON.stringify(frozen.price_card) !== JSON.stringify(options.priceCard)
    ) {
      throw new Error("resume options differ from the frozen manifest");
    }
    const plan = JSON.parse(readFileSync(planPath, "utf8")).plan;
    assertInputsUnchanged(manifest);
    return {
      outDir,
      plan,
      manifest,
      rows: JSON.parse(readFileSync(runsPath, "utf8")).rows,
    };
  }

  if (!existsSync(options.oldSkill)) throw new Error(`missing old skill: ${options.oldSkill}`);
  const plan = planRuns(options.cases, options.repeats, options.warmup, {
    condition: options.condition,
    capabilities: CASE_CAPABILITIES,
  });
  const manifest = buildManifest(options, plan);
  manifest.comparison.old_skill = resolve(options.oldSkill);
  writeJsonAtomic(manifestPath, manifest);
  writeJsonAtomic(planPath, {
    schema_version: 1,
    status: "in_progress",
    repeats: options.repeats,
    warmup: options.warmup,
    interleaved: true,
    order_reversed: true,
    plan,
  });
  writeJsonAtomic(runsPath, { schema_version: 2, rows: [] });
  return { outDir, plan, manifest, rows: [] };
}

function persistExperiment(experiment) {
  writeJsonAtomic(join(experiment.outDir, "plan.json"), {
    schema_version: 1,
    // "complete" means every planned step ran to a conclusion. A matrix whose
    // steps all failed to execute has as many rows as steps, but concluding
    // "complete" there would let a crashed run read as a finished experiment.
    // An input that drifted mid-batch invalidates the batch regardless of how
    // many steps concluded: the rows before the drift and after it were not
    // measuring the same thing, and completing anyway would certify a mixture.
    status: experiment.drift
      ? "invalid"
      : experiment.rows.length === experiment.plan.length
      && experiment.rows.every((row) => row.status !== "runner_failed")
      ? "complete"
      : "in_progress",
    drift: experiment.drift ?? null,
    repeats: experiment.manifest.comparison.repeats,
    warmup: experiment.manifest.comparison.warmup,
    interleaved: true,
    order_reversed: true,
    plan: experiment.plan,
  });
  writeJsonAtomic(join(experiment.outDir, "runs.json"), {
    schema_version: 2,
    expected_case_ids: experiment.manifest.comparison.cases,
    price_card: experiment.manifest.comparison.price_card,
    profile: experiment.manifest.comparison.profile,
    experiment_kind: experiment.manifest.comparison.kind,
    baseline_root: experiment.manifest.comparison.baseline_root ?? null,
    candidate_root: experiment.manifest.comparison.candidate_root ?? null,
    revisions: experiment.manifest.revisions ?? null,
    required_conditions: ["cold_start", "hot_run", "failure_recovery"],
    min_pairs_per_condition: 20,
    condition_evidence_required: true,
    measurement_coverage_required: true,
    require_capability_improvement: true,
    rows: experiment.rows,
  });
}

/**
 * Record why a batch may not be reported as complete.
 *
 * Written once, when the batch ends, beside the rows it describes. A v3 batch
 * has no such file: that is not a pass, it is a legacy batch whose freeze
 * guarantees predate this check, and offline re-adjudication labels it as
 * such rather than treating the absence as a clean bill of health.
 */
function writeFinalization(experiment) {
  writeJsonAtomic(join(experiment.outDir, "batch-finalization.json"), {
    schema_version: 1,
    status: experiment.drift
      ? "invalid"
      : (experiment.rows.length === experiment.plan.length
        && experiment.rows.every((row) => row.status !== "runner_failed")
        ? "complete"
        : "incomplete"),
    drift: experiment.drift ?? null,
    planned_runs: experiment.plan.length,
    recorded_runs: experiment.rows.length,
    runner_failed: experiment.rows.filter((row) => row.status === "runner_failed").length,
    // The identity a reader can check a claim against.
    frozen_hashes: experiment.manifest.hashes,
    frozen_revisions: experiment.manifest.revisions ?? null,
    comparison: {
      kind: experiment.manifest.comparison.kind,
      profile: experiment.manifest.comparison.profile,
      candidate_profile: experiment.manifest.comparison.candidate_profile,
      baseline_profile: experiment.manifest.comparison.baseline_profile,
      baseline_root: experiment.manifest.comparison.baseline_root ?? null,
      candidate_root: experiment.manifest.comparison.candidate_root ?? null,
      repeats: experiment.manifest.comparison.repeats,
      warmup: experiment.manifest.comparison.warmup,
      concurrency: experiment.manifest.comparison.concurrency,
    },
    completed_at: new Date().toISOString(),
  });
}

/**
 * Record a batch that cannot continue because its frozen inputs moved.
 *
 * The resume-time check throws before an experiment object exists, so without
 * this the only record of why a batch stopped would be a line on a terminal
 * that is already gone. The rows already collected are left exactly as they
 * are; only the plan's status and a finalization record are written.
 */
function markBatchInvalid(outDir, { phase, message }) {
  if (!outDir || !existsSync(outDir)) return;
  const drift = { detected_at: new Date().toISOString(), phase, message };
  const planPath = join(outDir, "plan.json");
  if (existsSync(planPath)) {
    try {
      const plan = JSON.parse(readFileSync(planPath, "utf8"));
      writeJsonAtomic(planPath, { ...plan, status: "invalid", drift });
    } catch {
      // A plan we cannot rewrite must not stop us recording the reason.
    }
  }
  let manifest = null;
  const manifestPath = join(outDir, "manifest.json");
  if (existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
      manifest = null;
    }
  }
  let recordedRuns = null;
  const runsPath = join(outDir, "runs.json");
  if (existsSync(runsPath)) {
    try {
      recordedRuns = JSON.parse(readFileSync(runsPath, "utf8")).rows?.length ?? null;
    } catch {
      recordedRuns = null;
    }
  }
  writeJsonAtomic(join(outDir, "batch-finalization.json"), {
    schema_version: 1,
    status: "invalid",
    drift,
    planned_runs: manifest?.planned_runs ?? null,
    recorded_runs: recordedRuns,
    frozen_hashes: manifest?.hashes ?? null,
    frozen_revisions: manifest?.revisions ?? null,
    comparison: manifest?.comparison ?? null,
    completed_at: drift.detected_at,
  });
}

async function runMatrix(options, codexHome) {
  // Gate the batch on what the child can actually reach, before a single token
  // is spent. The MCP lane run measured what happens without this: the agent
  // inherited the operator's Gmail and GitHub connectors, and one call
  // returned real sent-folder message ids into the recorded trace. Nothing
  // about that shows up in the rows, so a run contaminated this way reads
  // exactly like a clean one.
  try {
    assertLaneIsolation({
      codexHome,
      allowed: [],
      label: `--profile ${options.profile}`,
    });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  let experiment;
  try {
    experiment = loadOrCreateExperiment(options);
  } catch (error) {
    // A frozen-input mismatch means the batch cannot be measured as planned.
    // Say so on disk before exiting: the rows already collected stay as they
    // are, and the reason does not live only in this terminal.
    if (/frozen inputs no longer match the manifest/u.test(error.message)) {
      markBatchInvalid(options.outDir ? resolve(options.outDir) : null, {
        phase: "resume",
        message: error.message,
      });
    }
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  const rowsById = new Map(experiment.rows.map((row) => [row.run_id, row]));
  if (rowsById.size !== experiment.rows.length) {
    throw new Error("runs.json contains duplicate run ids; refusing to resume");
  }
  // A step whose runner never executed carries no measurement, so a resume
  // re-runs it instead of skipping it. Otherwise a matrix that crashed on its
  // first attempt could never be repaired without discarding its evidence.
  const completed = new Set(
    [...rowsById.values()].filter((row) => row.status !== "runner_failed").map((row) => row.run_id),
  );

  // One homes root per experiment, created here rather than per step. The
  // runner caches a fixture home per comparable unit so a `hot_run` repeat
  // starts from the warm state the previous repeat left behind; the cache is
  // module-level and spans steps, so the directory has to span them too. It
  // lives under the output directory so an interrupted matrix can `--resume`
  // into the same warm state instead of silently measuring a cold one.
  const homesRoot = join(experiment.outDir, "homes");
  mkdirSync(homesRoot, { recursive: true });

  const runStep = async (step) => {
  // Checked per step, not only at the resume entry. A long batch measures the
  // working tree it was pointed at; if that tree moves mid-run, the rows
  // before and after the move are not the same experiment and must not be
  // averaged into one report.
  if (!experiment.drift) {
    try {
      assertInputsUnchanged(experiment.manifest, `step ${step.run_id}`);
    } catch (error) {
      experiment.drift = {
        detected_at: new Date().toISOString(),
        phase: `step ${step.run_id}`,
        message: error.message,
      };
      process.stderr.write(`${error.message}\n`);
    }
  }
  if (experiment.drift) {
    process.stderr.write(`[invalid] skipping ${step.run_id}: frozen inputs drifted\n`);
    return;
  }
  if (completed.has(step.run_id)) {
    process.stderr.write(`[skip] ${step.run_id} (already recorded)\n`);
    return;
  }
  const stepProfile = profileForStep(step, experiment.manifest.comparison);
  const stepKind = experiment.manifest.comparison.kind;
  const attemptId = `${new Date().toISOString().replace(/\D/gu, "")}-${process.pid}`;
  const rawDir = join(
    experiment.outDir,
    "raw",
    step.variant,
    step.case_id,
    step.warmup ? `warmup-${step.warmup_index + 1}` : `r${step.repeat}`,
    attemptId,
  );
  process.stderr.write(
    `[${step.run_index + 1}/${experiment.plan.length}] ${step.case_id} ${step.variant} `
    + `${step.warmup ? `warmup-${step.warmup_index + 1}` : `r${step.repeat}`}\n`,
  );
  const stepRepoRoot = repoRootForStep(step, experiment.manifest.comparison);
  const stepProductRevision = stepRepoRoot === ROOT
    ? experiment.manifest.revisions?.candidate_root ?? null
    : experiment.manifest.revisions?.baseline_root ?? null;
  step.status = "running";
  step.started_at = new Date().toISOString();
  persistExperiment(experiment);
  const started = performance.now();
  let row;
  try {
    const result = await runAgentTraceEval({
      runner: createCodexExecRunner({
        model: options.model,
        reasoningEffort: options.effort,
        rawDir,
        profile: stepProfile,
        condition: step.condition,
        codexHome,
        repoRoot: stepRepoRoot,
        harnessRoot: ROOT,
        // The homes live under the output directory rather than under the
        // evaluator's per-call temp tree. That tree is removed in a `finally`
        // when the call returns, so a home cached for the next `hot_run`
        // repeat was gone before the repeat began: every repeat after the
        // first died in mkdtemp with ENOENT, and a matrix that cannot reach
        // its second repeat is not a slow matrix, it is a broken one. Under
        // the output directory the homes also survive `--resume`, so an
        // interrupted run continues its warm state instead of silently
        // restarting it cold.
        scratchRoot: homesRoot,
        // One reused home per comparable unit. The arm is part of the key on
        // purpose: an old step that wrote into the home a new step then reads
        // would hand the new arm the old arm's leftovers, and the pair would
        // be comparing a change against its own side effects.
        reuseKey: [
          stepKind,
          step.condition,
          step.case_id,
          step.variant,
          relative(ROOT, stepRepoRoot) || ".",
        ].join("|"),
      }),
      repeats: 1,
      skillPath: skillPathFor(
        step.variant,
        experiment.manifest.comparison.old_skill,
        stepKind,
        profileForStep(step, experiment.manifest.comparison),
      ),
      selectedCaseIds: [step.case_id],
      priceCard: experiment.manifest.comparison.price_card,
    });
    const single = result.cases[0] ?? {};
    row = {
      run_id: step.run_id,
      run_index: step.run_index,
      condition: step.condition,
      profile: stepProfile,
      experiment_kind: stepKind,
      product_root: relative(ROOT, stepRepoRoot) || ".",
      product_revision: stepProductRevision,
      capability_id: step.capability_id,
      case_id: step.case_id,
      variant: step.variant,
      repeat: step.repeat,
      warmup: step.warmup,
      warmup_index: step.warmup_index,
      first: step.first,
      // runCase absorbs a runner that threw or produced an unusable trace, so
      // the step never reaches the catch below. Recording either as
      // "completed" would make a step that never ran indistinguishable from
      // one that ran and was judged.
      status: UNUSABLE_STEP_CODES.has(single.usage_code)
        || EXECUTION_FAILURE_VIOLATIONS.some((code) => (single.violations ?? []).includes(code))
        ? "runner_failed"
        : "completed",
      passed: single.passed === true,
      violations: single.violations ?? [],
      violation_details: single.violation_details ?? [],
      accounting_status: single.accounting_status ?? "incomplete",
      usage_code: result.accounting_status === "complete" ? null : "CASE_ACCOUNTING_INCOMPLETE",
      // What the frozen manifest asked for, what the transport said it was
      // serving, and whether anything was rerouted underneath. A comparison
      // across two models is not a comparison of two skills.
      model: single.model ?? null,
      model_source: single.model_source ?? null,
      model_provider_ids: single.model_provider_ids ?? [],
      model_rerouted: single.model_rerouted === true,
      // Non-zero means the token figures on this row are the parent's share
      // only, so the row cannot be read as a whole-task total.
      subagent_spawns: single.subagent_spawns ?? 0,
      product_tool_calls: single.product_tool_calls_mean ?? null,
      model_rounds: single.model_rounds_mean ?? null,
      auxiliary_tool_calls: single.auxiliary_tool_calls_mean ?? null,
      total_tokens: single.total_tokens_mean ?? null,
      input_tokens: single.input_tokens_mean ?? null,
      output_tokens: single.output_tokens_mean ?? null,
      cached_tokens: single.cached_tokens_mean ?? null,
      uncached_tokens: single.uncached_tokens_mean ?? null,
      reasoning_tokens: single.reasoning_tokens_mean ?? null,
      cache_write_tokens: single.cache_write_tokens_mean ?? null,
      legacy_new_work_tokens: single.legacy_new_work_tokens_mean ?? null,
      cost: single.cost_mean ?? null,
      elapsed_ms: single.elapsed_ms_mean ?? null,
      provisioning_ms: single.provisioning_ms_mean ?? null,
      touched_real_home: (single.runs_touching_real_home ?? 0) > 0,
      // The case aggregate counts runs; the row about one case wants the
      // same fact as a boolean. Reading a field that does not exist there
      // yields undefined, which is false — so a real escape would have been
      // reported as its opposite. The names differ on purpose, and this is
      // the line where they meet.
      real_home_requested: (single.runs_requesting_real_home ?? 0) > 0,
      runs_requesting_real_home: single.runs_requesting_real_home ?? 0,
      condition_evidence: single.condition_evidence ?? null,
      artifact_oracle_result: single.artifact_oracle?.result ?? null,
      measurement_coverage: single.measurement_coverage ?? null,
      raw_dir: relative(experiment.outDir, rawDir),
      // The ledger this run's oracle read. `runs.json` otherwise stores the
      // verdicts those ledgers produced and not the ledgers themselves, so a
      // change to the scorer or the oracle cannot be applied to an
      // observation that was already paid for — only to a new run, and a new
      // run measures new behaviour rather than re-judging the same one. Both
      // paths stay relative to the output directory so the tree can be moved
      // without breaking a rescore.
      sandbox_ledger: single.run_evidence?.[0]?.sandbox_ledger
        ? relative(experiment.outDir, single.run_evidence[0].sandbox_ledger)
        : null,
      // The fixture home, relative for the same reason: the artefact oracle
      // reads the durable state there, and a rescore of a moved tree still has
      // to find it. An absolute path here would have made every archived
      // matrix unrescorable the day the disk it was written to moved.
      run_home: single.run_evidence?.[0]?.home
        ? relative(experiment.outDir, single.run_evidence[0].home)
        : null,
    };
  } catch (error) {
    row = {
      run_id: step.run_id,
      run_index: step.run_index,
      condition: step.condition,
      profile: stepProfile,
      experiment_kind: stepKind,
      product_root: relative(ROOT, stepRepoRoot) || ".",
      product_revision: stepProductRevision,
      capability_id: step.capability_id,
      case_id: step.case_id,
      variant: step.variant,
      repeat: step.repeat,
      warmup: step.warmup,
      warmup_index: step.warmup_index,
      first: step.first,
      status: "runner_failed",
      passed: false,
      violations: [{
        code: "runner_failed",
        detail: String(error?.message ?? error).slice(0, 300),
      }],
      // Repeated in the row so a step that never reached a provider is
      // diagnosable from runs.json alone, and echoed to stderr so it is
      // visible while a long matrix is still running rather than only after
      // someone goes looking for it.
      violation_details: [String(error?.message ?? error).slice(0, 300)],
      accounting_status: "incomplete",
      usage_code: "RUNNER_FAILED",
      condition_evidence: null,
      cost: null,
      touched_real_home: false,
      raw_dir: relative(experiment.outDir, rawDir),
    };
  }
  row.harness_elapsed_ms = Math.round((performance.now() - started) * 1000) / 1000;
  row.finished_at = new Date().toISOString();
  // A step that never reached a provider used to sit in runs.json as a bare
  // `runner_failed`, indistinguishable from a case the model actually failed,
  // and invisible until the whole matrix finished. Six of eight calibration
  // runs died this way and the log said nothing. Echo the reason as it
  // happens; the row keeps it for anyone reading the file later.
  if (row.status === "runner_failed") {
    const reasons = (row.violation_details ?? []).filter(Boolean);
    process.stderr.write(
      `[runner_failed] ${row.run_id}${reasons.length > 0 ? `: ${reasons.join(" | ")}` : ""}\n`,
    );
  }
  const previousIndex = experiment.rows.findIndex((existing) => existing.run_id === row.run_id);
  if (previousIndex === -1) experiment.rows.push(row);
  else experiment.rows[previousIndex] = row;
  completed.add(step.run_id);
  step.status = row.status;
  step.finished_at = row.finished_at;
  persistExperiment(experiment);
  };

  // Units run concurrently, but never two that share a home.
  //
  // The reuse key deliberately excludes the repeat: a `hot_run` repeat is warm
  // because it inherits the state its predecessor left behind. Two repeats in
  // flight at once would each start from the same warm home and race for it, so
  // the measurement would no longer be the one the matrix claims to take. Units
  // are therefore grouped by exactly the tuple the key is built from and each
  // group advances serially; only whole groups overlap.
  //
  // The state this loop mutates (`experiment.rows`, `completed`, `step.status`)
  // is touched only in the synchronous stretch after each awaited call returns,
  // and `persistExperiment` is synchronous too, so overlapping groups cannot
  // interleave a write. What concurrency does change is contention, which is a
  // measurement question rather than a correctness one — see `validateConcurrency`.
  const homeGroupOf = (step) => {
    const stepKind = experiment.manifest.comparison.kind;
    return [
      stepKind,
      step.condition,
      step.case_id,
      step.variant,
      relative(ROOT, repoRootForStep(step, experiment.manifest.comparison)) || ".",
    ].join("|");
  };
  const groups = new Map();
  for (const step of experiment.plan) {
    // Reported here rather than inside `runStep`: an already-recorded step is
    // never scheduled, so the worker's own skip guard would never reach it and
    // a resume would print nothing at all. The count of skipped steps is how a
    // reader tells "resumed and had nothing left" from "ran and did nothing".
    if (completed.has(step.run_id)) {
      process.stderr.write(`[skip] ${step.run_id} (already recorded)\n`);
      continue;
    }
    const key = homeGroupOf(step);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(step);
  }
  // Largest group first: it is the long pole, and starting it last would leave
  // the other workers idle while it finished on its own.
  const queue = [...groups.values()].sort((a, b) => b.length - a.length);
  let next = 0;
  // `Math.min(undefined, n)` is NaN and `Array.from({length: NaN})` is empty,
  // so an unset concurrency produced a matrix that exited 0 having run nothing
  // at all — indistinguishable, from the outside, from a matrix whose steps
  // were all skipped. The plan's own length is the floor: if the plan has work
  // and no worker is left to do it, that is a bug here, not an empty matrix.
  const requested = Number.isSafeInteger(options.concurrency) ? options.concurrency : 1;
  const workerCount = Math.max(1, Math.min(requested, queue.length || 1));
  if (experiment.plan.some((step) => !completed.has(step.run_id)) && workerCount < 1) {
    throw new Error("paired matrix has pending steps but no worker to run them");
  }
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (next < queue.length) {
      const group = queue[next];
      next += 1;
      for (const step of group) await runStep(step);
    }
  }));

  // Written once more at the end so plan.json always agrees with runs.json. A
  // resume that had nothing left to run persists nothing inside the loop, and
  // would otherwise leave the plan describing an older state of the rows.
  persistExperiment(experiment);
  // One last check before the batch can read as finished. A tree that moved
  // during the final step would otherwise produce a complete plan over rows
  // measured from two different states.
  if (!experiment.drift) {
    try {
      assertInputsUnchanged(experiment.manifest, "batch completion");
    } catch (error) {
      experiment.drift = {
        detected_at: new Date().toISOString(),
        phase: "batch completion",
        message: error.message,
      };
      process.stderr.write(`${error.message}\n`);
    }
  }
  writeFinalization(experiment);
  persistExperiment(experiment);
  process.stderr.write(
    `wrote ${experiment.rows.length} recorded runs to ${join(experiment.outDir, "runs.json")}`
    + `${experiment.drift ? " (batch INVALID: frozen inputs drifted)" : ""}\n`,
  );
  if (experiment.drift) process.exitCode = 3;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  let parsed = null;
  try {
    parsed = parsePairedMatrixArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n${usage()}\n`);
    process.exitCode = 2;
  }
  if (parsed) {
    // The isolated home is built before the experiment is loaded and torn down
    // after the last row is persisted, on every exit path including the
    // throwing ones. It holds the operator's provider bearer token verbatim;
    // a directory left behind by a crashed batch would keep a live secret on
    // disk in a place no cleanup job knows to look.
    let isolated = null;
    try {
      assertRequiredModel(parsed.model);
      isolated = buildIsolatedCodexHome({ model: parsed.model });
      // The Skill is the thing under test. If the isolated home came up
      // without it, the agent is being measured on a task with no
      // instructions — which reads as a model failure and is not one.
      if (!isolated.copiedSkills.includes("zy-mail")) {
        throw new Error(
          "the isolated codex home has no `zy-mail` skill, so the agent would "
          + "be measured without the instructions under test. Check that "
          + "$CODEX_HOME/skills/zy-mail exists before measuring anything.",
        );
      }
      await runMatrix(parsed, isolated.home);
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 2;
    } finally {
      isolated?.dispose();
    }
  }
}
