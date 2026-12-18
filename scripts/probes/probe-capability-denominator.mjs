/**
 * Does the §7 denominator actually come from the matrix?
 *
 * The acceptance criteria say the denominator is every `Agent 目标=Yes` row and
 * "不得只抽已有工具". Before this gate existed, a green run measured six
 * convenient CLI scenarios and read as §7 satisfied. Two failure modes matter
 * and neither is visible from a passing run:
 *
 *   1. The denominator drifts from the matrix — hardcoded, or parsed wrongly —
 *      so adding a matrix row does not change what the run must cover.
 *   2. A goal points at a capability id the matrix never listed. That counts as
 *      coverage of nothing while looking deliberate, and it *shrinks* `missing`,
 *      which is the one number a reader would check.
 *
 * Both are checked here against synthetic matrices written to a temp root, so
 * the probe never edits the real one.
 */
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { capabilityCoverage, requiredCapabilityIds } from "../../scripts/measure-agent-efficiency.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MATRIX_REL = "docs/specs/agent-entry-capability-matrix.md";
const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });

function fakeRoot(matrixText) {
  const root = mkdtempSync(join(tmpdir(), "zy-mail-denominator-"));
  mkdirSync(join(root, dirname(MATRIX_REL)), { recursive: true });
  writeFileSync(join(root, MATRIX_REL), matrixText, "utf8");
  return root;
}

const row = (id, agentTarget) => `| ${id} | 能力 ${id} | ${agentTarget} | a | b | 覆盖 | 说明 |`;

// --- the real matrix, real goals -------------------------------------------
const realRequired = requiredCapabilityIds(REPO);
const realCoverage = capabilityCoverage(undefined, REPO);

check(
  "the real denominator is read from the matrix, not hardcoded",
  realRequired.length > 0
    && new Set(realRequired).size === realRequired.length
    && realRequired.every((id) => /^C\d+$/u.test(id)),
  `required=${realRequired.length}`,
);
check(
  "human-boundary rows stay out of the denominator",
  !realRequired.includes("C30") && !realRequired.includes("C31"),
  `C30/C31 declared human boundary: ${!realRequired.includes("C30") && !realRequired.includes("C31")}`,
);
check(
  "the shipped run is honestly incomplete, and names what is only partly measured",
  // Three states now, so "incomplete" can mean two different things and the
  // probe has to distinguish them: something no goal names at all, or
  // something whose only goal stops at an irreversible or human-only boundary.
  // Collapsing the second into coverage is what would make a green run lie.
  realCoverage.complete === false
    && (realCoverage.missing.length > 0 || realCoverage.partial_count > 0),
  `covered ${realCoverage.covered_count}, partial ${realCoverage.partial_count} [${(realCoverage.partial || []).join(",")}], missing ${realCoverage.missing.length}`,
);
check(
  "every required capability lands in exactly one of covered / partial / missing",
  realCoverage.covered_count + realCoverage.partial_count + realCoverage.missing.length
    === realCoverage.required_count
    // And no id is claimed twice: a capability measured fully by one goal and
    // partly by another counts once, as covered.
    && new Set([...realCoverage.covered, ...realCoverage.partial, ...realCoverage.missing]).size
      === realCoverage.required_count,
  `covered ${realCoverage.covered_count} + partial ${realCoverage.partial_count} + missing ${realCoverage.missing.length} vs required ${realCoverage.required_count}`,
);
check(
  "covered is a subset of required",
  realCoverage.covered.every((id) => realCoverage.required.includes(id)),
  realCoverage.covered.join(","),
);
check(
  "no goal points at an id the matrix does not list",
  realCoverage.ids_not_in_matrix.length === 0,
  realCoverage.ids_not_in_matrix.join(",") || "none",
);

// --- the denominator moves with the matrix ---------------------------------
const shrunk = fakeRoot([row("C01", "Yes"), row("C02", "Yes"), row("C03", "No"), ""].join("\n"));
const goals = [{ id: "g1", capability_ids: ["C01", "C02"] }];
const shrunkCoverage = capabilityCoverage(goals, shrunk);
check(
  "adding or removing a matrix row moves the denominator",
  requiredCapabilityIds(shrunk).length === 2 && shrunkCoverage.complete === true,
  `required=${requiredCapabilityIds(shrunk).join(",")} complete=${shrunkCoverage.complete}`,
);

const widened = fakeRoot([row("C01", "Yes"), row("C02", "Yes"), row("C03", "Yes"), ""].join("\n"));
const widenedCoverage = capabilityCoverage(goals, widened);
check(
  "a newly required row immediately breaks completeness",
  widenedCoverage.complete === false && widenedCoverage.missing.join(",") === "C03",
  `missing=${widenedCoverage.missing.join(",")}`,
);

// --- a typo must not read as coverage --------------------------------------
const typo = capabilityCoverage([{ id: "g1", capability_ids: ["C01", "C99"] }], shrunk);
check(
  "an id absent from the matrix is caught, not counted",
  typo.ids_not_in_matrix.join(",") === "C99" && typo.complete === false,
  `ids_not_in_matrix=${typo.ids_not_in_matrix.join(",")} complete=${typo.complete}`,
);

// --- a goal that evidences nothing is named --------------------------------
const unattributed = capabilityCoverage([{ id: "control" }], shrunk);
check(
  "a goal with no capability id is listed, not silently counted",
  unattributed.goals_without_capability.join(",") === "control" && unattributed.covered_count === 0,
  `goals_without_capability=${unattributed.goals_without_capability.join(",")}`,
);

rmSync(shrunk, { recursive: true, force: true });
rmSync(widened, { recursive: true, force: true });

const failed = results.filter((item) => !item.ok);
for (const item of results) {
  process.stdout.write(`${item.ok ? "ok  " : "FAIL"} ${item.name}${item.detail ? ` — ${item.detail}` : ""}\n`);
}
process.stdout.write(`\n${results.length - failed.length}/${results.length}\n`);
process.exitCode = failed.length === 0 ? 0 : 1;
