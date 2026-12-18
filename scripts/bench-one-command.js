/**
 * Direct alternating A/B for a single command.
 *
 * The end-to-end harness is the right instrument for deciding whether a
 * *goal* got cheaper or slower. It is the wrong one for a 2 ms question: a
 * goal is several process spawns plus JSON parsing, so a real effect and
 * machine noise arrive at the same place in the output.
 *
 * This runs the one command, on both trees, in the same process, alternating
 * sides and reversing the order every round. The first warm-up round on each
 * side is discarded so the comparison is not between a cold and a warm page
 * cache.
 *
 *   node scripts/bench-one-command.js <baselineRoot> <candidateRoot> \
 *     --rounds 40 -- -- query search --limit 5 --agent-json
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

function flag(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const rounds = Number(flag("--rounds", "30"));
const separator = process.argv.indexOf("--");
const commandArgs = separator === -1 ? [] : process.argv.slice(separator + 1);
const sides = [
  { label: "baseline", root: resolve(process.argv[2]) },
  { label: "candidate", root: resolve(process.argv[3]) },
];

if (sides.some((side) => !side.root) || commandArgs.length === 0) {
  process.stderr.write(
    "usage: bench-one-command.js <baselineRoot> <candidateRoot> --rounds N -- <command...>\n",
  );
  process.exitCode = 2;
  process.exit(2);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
  return sorted[index];
}

function runOnce(side, home) {
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, [join(side.root, "bin", "zy-mail.js"), ...commandArgs], {
    // Each tree runs in its own checkout. Sharing one cwd measured the baseline
    // binary from inside the candidate's working tree, which inflated a real
    // difference into a phantom one: `query search` read +1.626 ms
    // CI [0.839, 2.412] with a shared cwd and +0.787 ms CI [-0.521, 2.094] with
    // a per-side one — the first excluded zero, the second does not. Anything
    // that resolves a path relative to cwd (config lookup, skill discovery,
    // plugin roots) is reading the other tree's files.
    cwd: side.root,
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home },
  });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  return { ms, ok: result.status === 0, stdoutBytes: Buffer.byteLength(result.stdout || "") };
}

const homes = sides.map(() => mkdtempSync(join(tmpdir(), "zymail-bench-")));
const samples = sides.map(() => []);

/**
 * Seed one mailbox per side.
 *
 * Each side is seeded from its *own* tree, so a schema difference between the
 * two shows up as a difference in what is being measured rather than as a
 * seeding failure on one side only.
 */
function seed(home, root, count) {
  const code = `
    import { getDb, initSchema, closeDb } from ${JSON.stringify(join(root, "src/db/index.js"))};
    const db = getDb();
    initSchema(db);
    for (let i = 1; i <= ${count}; i += 1) {
      db.prepare("INSERT INTO emails(message_id, subject, from_addr, date, text_body, direction) VALUES (?,?,?,?,?,?)")
        .run(\`bench-\${i}@example.com\`, \`Synthetic \${i}\`, \`sender\${i}@example.com\`,
             \`2026-09-\${String(1 + (i % 20)).padStart(2, "0")}T09:00:00+08:00\`,
             \`正文内容 \${i} 项目评审与会议纪要\`, "inbound");
    }
    closeDb();
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    env: { ...process.env, ZYMAIL_HOME: home },
  });
  if (result.status !== 0) {
    throw new Error(`fixture seed failed for ${root}: ${result.stderr}`);
  }
}

try {
  sides.forEach((side, index) => {
    seed(homes[index], side.root, 35);
  });
  // One untimed warm-up per side. Without it the first round pays for the
  // page cache and the loser is whichever tree ran second.
  sides.forEach((side, index) => {
    runOnce(side, homes[index]);
  });
  for (let round = 0; round < rounds; round += 1) {
    const order = round % 2 === 0 ? [0, 1] : [1, 0];
    for (const index of order) {
      samples[index].push(runOnce(sides[index], homes[index]));
    }
  }
} finally {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
}

const report = sides.map((side, index) => {
  const times = samples[index].map((item) => item.ms).sort((a, b) => a - b);
  const failures = samples[index].filter((item) => !item.ok).length;
  return {
    label: side.label,
    n: times.length,
    failures,
    min: Math.round(times[0] * 1000) / 1000,
    p50: Math.round(percentile(times, 50) * 1000) / 1000,
    p95: Math.round(percentile(times, 95) * 1000) / 1000,
    max: Math.round(times.at(-1) * 1000) / 1000,
  };
});

// Paired differences, matched by round, the same standard the goal layer uses.
const deltas = [];
for (let round = 0; round < rounds; round += 1) {
  deltas.push(samples[1][round].ms - samples[0][round].ms);
}
const mean = deltas.reduce((sum, value) => sum + value, 0) / deltas.length;
const sd = Math.sqrt(
  deltas.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(1, deltas.length - 1),
);
const halfWidth = (sd / Math.sqrt(deltas.length)) * 2.045;

process.stdout.write(`${JSON.stringify({
  command: commandArgs,
  rounds,
  sides: report,
  paired_delta_ms: {
    mean: Math.round(mean * 1000) / 1000,
    ci95: [Math.round((mean - halfWidth) * 1000) / 1000, Math.round((mean + halfWidth) * 1000) / 1000],
  },
}, null, 2)}\n`);
