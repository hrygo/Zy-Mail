import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runVerification } from "../scripts/verify.js";
import { historicalUpgradeSkipReason } from "./helpers/historical-upgrade-release.js";

test("release output preflight stops before running gates and preserves unknown entries", async () => {
  const distDir = mkdtempSync(join(tmpdir(), "zymail-dist-preflight-"));
  const reports = [];
  try {
    const legacy = join(distDir, "public");
    const launchers = join(distDir, "launchers");
    mkdirSync(legacy);
    mkdirSync(launchers);
    writeFileSync(join(legacy, "zymail-0.1.0.tgz"), "previous package");
    writeFileSync(join(distDir, "zymail-0.1.0-windows.zip"), "previous archive");
    writeFileSync(join(distDir, ".DS_Store"), "Finder metadata");
    for (const file of ["Zy-Mail-install.sh", "Zy-Mail-install.ps1"]) {
      writeFileSync(join(launchers, file), "archived launcher");
    }

    const calls = [];
    const errors = [];
    const verify = async () => {
      const result = await runVerification({
        distDir,
        run: async tasks => {
          calls.push(...tasks);
          return tasks.map(task => ({ name: task.name, exit_code: 0 }));
        },
        log: () => {}, error: message => errors.push(message),
      });
      reports.push(result.output);
      return result;
    };
    assert.equal((await verify()).exit_code, 0);
    assert.ok(calls.length > 0);
    calls.length = 0;

    const offline = join(distDir, "offline");
    mkdirSync(offline);
    writeFileSync(join(offline, "keep.txt"), "user archive");
    writeFileSync(join(legacy, "keep.txt"), "user document");
    const blocked = await verify();
    assert.equal(blocked.exit_code, 1);
    assert.equal(blocked.failed_step, "Release output preflight");
    assert.deepEqual(calls, []);
    assert.match(errors.join("\n"), /RELEASE_BOUNDARY_FAILED/);
    assert.ok(errors.some(message => message.includes(offline)));
    assert.ok(errors.some(message => message.includes(legacy)));
    assert.equal(readFileSync(join(offline, "keep.txt"), "utf8"), "user archive");
    assert.equal(readFileSync(join(legacy, "keep.txt"), "utf8"), "user document");
    assert.equal(readFileSync(join(legacy, "zymail-0.1.0.tgz"), "utf8"), "previous package");
    const report = JSON.parse(readFileSync(join(blocked.output, "results.json"), "utf8"));
    assert.deepEqual(report.results.map(row => [row.name, row.exit_code]), [[blocked.failed_step, 1]]);
  } finally {
    for (const directory of [distDir, ...reports]) rmSync(directory, { recursive: true, force: true });
  }
});

test("independent release gates share a phase; package writers wait for all readers", async () => {
  const groups = [];
  const result = await runVerification({
    spawn: () => { throw new Error("sequential verification must not run"); },
    run: async tasks => {
      groups.push(tasks.map(task => task.args.join(" ")));
      return tasks.map(task => ({ name: task.name, exit_code: 0 }));
    },
    log: () => {}, error: () => {},
  });
  assert.equal(result.exit_code, 0);
  const functional = groups.find(group => group.some(argv => argv.includes("test:all")));
  assert.ok(functional.some(argv => argv.includes("test:knowledge-v2")));
  assert.ok(functional.some(argv => argv.includes("scripts/run-probes.js")));
  const buildIndex = groups.findIndex(group => group.some(argv => argv.includes("scripts/build-release.js")));
  assert.ok(buildIndex > groups.indexOf(functional));
  assert.ok(groups[buildIndex + 1].some(argv => argv.includes("scripts/run-upgrade-matrix-step.js")));
  assert.ok(groups[buildIndex + 1].some(argv => argv.includes("scripts/verify-release.js")));
  assert.equal(groups.flat().length, 17, "every existing release gate still executes");
});

test("packaging and its artifact checks run in production mode", async () => {
  const calls = [];
  const result = await runVerification({
    run: async tasks => {
      calls.push(...tasks);
      return tasks.map(task => ({ name: task.name, exit_code: 0 }));
    },
    log: () => {}, error: () => {},
  });
  assert.equal(result.exit_code, 0);
  for (const name of ["WebUI production build", "Release package build", "Upgrade matrix (actual-package sources)", "Release package verification"]) {
    assert.equal(calls.find(task => task.name === name)?.nodeEnv, "production", name);
  }
  assert.equal(calls.find(task => task.name === "Full test suite (Node + WebUI)")?.nodeEnv, undefined);
});

test("a failed parallel gate retains its status and blocks package building", async () => {
  const calls = [];
  const result = await runVerification({
    spawn: () => { throw new Error("sequential verification must not run"); },
    run: async tasks => {
      calls.push(...tasks);
      return tasks.map(task => ({ name: task.name,
        exit_code: task.args.includes("test:knowledge-v2") ? 7 : 0 }));
    },
    log: () => {}, error: () => {},
  });
  assert.equal(result.exit_code, 7);
  assert.ok(calls.every(task => !task.args.includes("scripts/build-release.js")));
});

test("the full test command runs both complete suites and propagates either failure", async () => {
  const { runAllTests } = await import("../scripts/test-all.js");
  const calls = [];
  const result = await runAllTests({
    run: async tasks => {
      calls.push(...tasks);
      return tasks.map(task => ({ name: task.name,
        exit_code: task.args.includes("webui:test") ? 9 : 0 }));
    },
    log: () => {},
  });
  assert.equal(result.exit_code, 9);
  assert.deepEqual(calls.map(task => task.args), [["run", "test:node"], ["run", "webui:test", "--", "--maxWorkers=2"]]);
});

test("one verified package preparation feeds independent runtime copies and rejects corruption", async () => {
  const { prepareMatrixRuntime, copyMatrixRuntime } = await import("../scripts/lib/matrix-runtime.js");
  const output = mkdtempSync(join(tmpdir(), "zymail-matrix-runtime-test-"));
  try {
    const artifact = join(output, "candidate.tgz");
    writeFileSync(artifact, "synthetic package bytes");
    let installs = 0;
    const seed = await prepareMatrixRuntime({ artifact, output: join(output, "seed"),
      install: async ({ stageDir }) => {
        installs++;
        const pkg = join(stageDir, "node_modules", "zymail");
        mkdirSync(pkg, { recursive: true });
        writeFileSync(join(pkg, "package.json"), '{"name":"zymail","version":"9.9.9"}');
        writeFileSync(join(pkg, "entry.js"), "original");
        const bin = join(stageDir, "node_modules", ".bin");
        mkdirSync(bin);
        symlinkSync(join(pkg, "entry.js"), join(bin, "zy-mail"));
      } });
    const first = join(output, "first");
    const second = join(output, "second");
    copyMatrixRuntime({ seed, stageDir: first });
    copyMatrixRuntime({ seed, stageDir: second });
    assert.equal(installs, 1);
    writeFileSync(join(first, "node_modules", "zymail", "entry.js"), "changed");
    assert.equal(readFileSync(join(second, "node_modules", "zymail", "entry.js"), "utf8"), "original");
    assert.equal(readFileSync(join(seed.stageDir, "node_modules", "zymail", "entry.js"), "utf8"), "original");
    writeFileSync(join(seed.stageDir, "node_modules", "zymail", "entry.js"), "corrupted");
    assert.throws(() => copyMatrixRuntime({ seed, stageDir: join(output, "third") }), /MATRIX_RUNTIME_CONFLICT/);
  } finally { rmSync(output, { recursive: true, force: true }); }
});

test("matrix runtime preparation rejects artifact identity changes", async () => {
  const { prepareMatrixRuntime } = await import("../scripts/lib/matrix-runtime.js");
  const output = mkdtempSync(join(tmpdir(), "zymail-matrix-runtime-identity-"));
  try {
    const artifact = join(output, "candidate.tgz");
    writeFileSync(artifact, "synthetic");
    await assert.rejects(() => prepareMatrixRuntime({ artifact, output: join(output, "seed"),
      packageHash: `sha256:${"0".repeat(64)}`, install: async () => { throw new Error("must not install"); } }),
    /MATRIX_RUNTIME_CONFLICT/);
  } finally { rmSync(output, { recursive: true, force: true }); }
});

test("matrix runtime preparation copies only a verified npm content cache and stays offline", async () => {
  const { prepareMatrixRuntime } = await import("../scripts/lib/matrix-runtime.js");
  const output = mkdtempSync(join(tmpdir(), "zymail-matrix-runtime-cache-"));
  try {
    const artifact = join(output, "candidate.tgz");
    writeFileSync(artifact, "synthetic");
    const seedDir = join(output, "npm-seed");
    mkdirSync(join(seedDir, "_cacache"), { recursive: true });
    writeFileSync(join(seedDir, "_cacache", "marker"), "cached bytes");
    writeFileSync(join(seedDir, "must-not-copy"), "outside content cache");
    let observed;
    await prepareMatrixRuntime({ artifact, output: join(output, "seed"), npmCacheSeed: seedDir,
      install: async ({ stageDir, env }) => {
        observed = {
          offline: env.npm_config_offline,
          marker: readFileSync(join(env.npm_config_cache, "_cacache", "marker"), "utf8"),
          outsideCopied: existsSync(join(env.npm_config_cache, "must-not-copy")),
        };
        const pkg = join(stageDir, "node_modules", "zymail");
        mkdirSync(pkg, { recursive: true });
        writeFileSync(join(pkg, "package.json"), '{"name":"zymail","version":"9.9.9"}');
      } });
    assert.deepEqual(observed, { offline: "true", marker: "cached bytes", outsideCopied: false });
  } finally { rmSync(output, { recursive: true, force: true }); }
});

test("matrix runtime preparation fails closed when the npm cache seed is incomplete", async () => {
  const { prepareMatrixRuntime } = await import("../scripts/lib/matrix-runtime.js");
  const output = mkdtempSync(join(tmpdir(), "zymail-matrix-runtime-cache-missing-"));
  try {
    const artifact = join(output, "candidate.tgz");
    writeFileSync(artifact, "synthetic");
    let installed = false;
    await assert.rejects(() => prepareMatrixRuntime({ artifact, output: join(output, "seed"),
      npmCacheSeed: join(output, "missing"), install: async () => { installed = true; } }),
    /MATRIX_RUNTIME_CONFLICT: npm cache seed is missing _cacache/);
    assert.equal(installed, false);
  } finally { rmSync(output, { recursive: true, force: true }); }
});

test("a prepared runtime cannot import files through links outside its isolated seed", async () => {
  const { prepareMatrixRuntime } = await import("../scripts/lib/matrix-runtime.js");
  const output = mkdtempSync(join(tmpdir(), "zymail-matrix-runtime-link-"));
  try {
    const artifact = join(output, "candidate.tgz");
    const external = join(output, "external.txt");
    writeFileSync(artifact, "synthetic");
    writeFileSync(external, "must not be imported");
    await assert.rejects(() => prepareMatrixRuntime({ artifact, output: join(output, "seed"),
      install: async ({ stageDir }) => {
        const pkg = join(stageDir, "node_modules", "zymail");
        mkdirSync(pkg, { recursive: true });
        writeFileSync(join(pkg, "package.json"), "{}");
        symlinkSync(external, join(pkg, "outside"));
      } }), /runtime link escapes seed/);
  } finally { rmSync(output, { recursive: true, force: true }); }
});

test("historical runtime fixtures retain frozen migration inputs without copying developer archives", {
  skip: historicalUpgradeSkipReason(),
}, async () => {
  const { existsSync } = await import("node:fs");
  const { historicalUpgradeRelease } = await import("./helpers/historical-upgrade-release.js");
  const { withUpgradeSource } = await import("./helpers/upgrade-source-fixtures.js");
  const { createDatabase } = await import("../src/db/driver.js");
  const { catalog } = historicalUpgradeRelease();
  await withUpgradeSource({ version: "1.17.0", variant: "legacy", catalog }, async ctx => {
    for (const name of ["package.json", "src/db/migrations/definitions.js", "bin/zy-mail.js"]) {
      assert.equal(existsSync(join(ctx.runtimeDir, name)), true, name);
    }
    for (const name of ["docs", "test", "issues"]) {
      assert.equal(existsSync(join(ctx.runtimeDir, name)), false, name);
    }
    const db = createDatabase(ctx.dbPath, { readonly: true });
    try { assert.equal(db.prepare("SELECT COUNT(*) AS n FROM emails").get().n, 8); }
    finally { db.close(); }
  });
});
