/** Recognise only the original, intermediate and final states of one cutover. */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson } from "../migration-v2/journal.js";
import { hashSourceValue, upgradeError } from "../upgrade/catalog.js";
import { assertManagedPath, runtimePointers } from "../upgrade/input.js";
import { replaceRuntimeLink } from "./runtime.js";

const same = (a, b) => hashSourceValue(a) === hashSourceValue(b);
const fail = (code = "UPGRADE_BUILD_CONFLICT") => upgradeError(code,
  "Runtime pointers do not match their bound cutover intent");
const seal = body => ({ ...body, record_hash: hashSourceValue(body) });

function intentFor({ input, paths, versionDir, original, runtimeIdentity }) {
  const target = realpathSync(versionDir);
  const current = { exists: true, target, link_text: versionDir };
  // A fresh install may already point current at the target after the
  // pre-login activation. Compare resolved targets so a junction's textual
  // spelling cannot be mistaken for a previous runtime.
  const previous = original.current.exists && original.current.target !== target
    ? original.current : original.previous;
  return seal({ schema_version: 1, input_hash: hashSourceValue(input),
    runtime_identity: runtimeIdentity, app_root: paths.appRoot, version_dir: versionDir,
    original, expected: { current, previous } });
}

export function inspectRuntimeCutover(options) {
  const { input, paths, original } = options;
  const intentPath = join(input.job_root, "runtime-intent.json");
  assertManagedPath(input.paths.home, intentPath, { regularFile: true });
  const intent = intentFor(options);
  const actual = runtimePointers(paths.appRoot);
  if (!existsSync(intentPath)) {
    if (!same(actual, original)) throw fail("UPGRADE_JOB_CONFLICT");
    return { state: "original", intent, intentPath, present: false };
  }
  let record;
  try { record = JSON.parse(readFileSync(intentPath, "utf8")); } catch { throw fail(); }
  if (!same(record, intent)) throw fail();
  if (same(actual, intent.expected)) return { state: "published", intent, intentPath, present: true };
  if (same(actual, original)) return { state: "original", intent, intentPath, present: true };
  if (same(actual.current, intent.expected.current) && same(actual.previous, original.previous)) {
    return { state: "current_published", intent, intentPath, present: true };
  }
  throw fail();
}

export async function activateRuntimeCutover({ activate, ...options }) {
  let observed = inspectRuntimeCutover(options);
  if (!observed.present) atomicWriteJson(observed.intentPath, observed.intent);
  observed = inspectRuntimeCutover(options);
  if (observed.state === "original") {
    const result = await activate({ paths: options.paths, versionDir: options.versionDir });
    if (result?.ok !== true) throw fail();
  } else if (observed.state === "current_published") {
    // Re-running activateVersion here would remember the new current as the
    // old version. Complete only the missing previous pointer instead.
    if (!observed.intent.expected.previous.exists) throw fail();
    replaceRuntimeLink(options.paths.previousLink, observed.intent.expected.previous.link_text);
  }
  if (inspectRuntimeCutover(options).state !== "published") throw fail();
  const receipt = seal({ schema_version: 1, input_hash: hashSourceValue(options.input),
    intent_hash: observed.intent.record_hash, pointers: observed.intent.expected });
  const receiptPath = join(options.input.job_root, "runtime.json");
  assertManagedPath(options.input.paths.home, receiptPath, { regularFile: true });
  if (existsSync(receiptPath)) {
    let previous;
    try { previous = JSON.parse(readFileSync(receiptPath, "utf8")); } catch { throw fail(); }
    if (!same(previous, receipt)) throw fail();
  } else atomicWriteJson(receiptPath, receipt);
  return observed.intent.expected;
}

/** Completed cutovers are inspected without changing pointers or receipts. */
export function verifyRuntimeCutover(options) {
  const observed = inspectRuntimeCutover(options);
  if (!observed.present || observed.state !== "published") throw fail();
  const path = join(options.input.job_root, "runtime.json");
  assertManagedPath(options.input.paths.home, path, { regularFile: true });
  let receipt;
  try { receipt = JSON.parse(readFileSync(path, "utf8")); } catch { throw fail(); }
  const expected = seal({ schema_version: 1, input_hash: hashSourceValue(options.input),
    intent_hash: observed.intent.record_hash, pointers: observed.intent.expected });
  if (!same(receipt, expected)) throw fail();
  return observed.intent.expected;
}
