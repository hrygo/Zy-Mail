import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test, { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("Release Gateways (Subproject A)", () => {
  it("defines test:node, test:webui, test:all, check:imports and test in package.json without retired release scripts", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    assert.equal(pkg.scripts["test:node"], "node scripts/test-runner.js");
    assert.equal(pkg.scripts["test:webui"], "npm run webui:test");
    assert.equal(pkg.scripts["test:all"], "node scripts/test-all.js");
    assert.equal(pkg.scripts["check:imports"], "node scripts/check-imports.js");
    assert.equal(pkg.scripts["test"], "npm run test:all");
    for (const name of ["verify", "release:build", "release:prepare", "release:verify", "scan:published"]) {
      assert.equal(pkg.scripts[name], undefined, `${name} must stay retired`);
    }
  });

  it("check-imports succeeds on core modules", () => {
    const res = spawnSync(process.execPath, ["scripts/check-imports.js"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /All imports OK/);
  });

  it("CI runs bounded parallel scoped jobs with complete static gates and read-only safety", () => {
    const ciFile = join(repoRoot, ".github/workflows/ci.yml");
    assert.ok(existsSync(ciFile), ".github/workflows/ci.yml must exist");
    const content = readFileSync(ciFile, "utf8");
    assert.match(content, /^on:\n  push:\n    branches: \[main\]\n  pull_request:\n    branches: \[main\]\n  workflow_dispatch:\n    inputs:\n      mode:\n/m);
    assert.match(content, /if: github\.event_name != 'workflow_dispatch' \|\| github\.ref == 'refs\/heads\/main'/);
    assert.match(content, /^permissions:\n  contents: read\n\n/m);
    assert.match(content, /group:.*github\.ref/);
    assert.match(content, /cancel-in-progress: true/);
    const jobs = content.split("\njobs:\n")[1];
    assert.deepEqual(
      [...jobs.matchAll(/^  ([\w-]+):$/gm)].map((match) => match[1]),
      ["quick-check", "webui-and-compat", "knowledge-and-probes", "node-suite", "windows-smoke", "desktop-check", "desktop-check-windows"],
    );
    assert.match(jobs, /quick-check:[\s\S]*?runs-on: ubuntu-24\.04\n    timeout-minutes: 6/);
    assert.match(jobs, /webui-and-compat:[\s\S]*?needs: quick-check[\s\S]*?timeout-minutes: 6/);
    assert.match(jobs, /knowledge-and-probes:[\s\S]*?needs: quick-check[\s\S]*?timeout-minutes: 8/);
    assert.match(jobs, /node-suite:[\s\S]*?needs: quick-check[\s\S]*?timeout-minutes: 12[\s\S]*?fail-fast: false[\s\S]*?shard: \[1, 2, 3, 4\]/);
    assert.match(jobs, /windows-smoke:[\s\S]*?needs: quick-check[\s\S]*?runs-on: windows-2025\n    timeout-minutes: 15/);
    assert.match(jobs, /desktop-check:[\s\S]*?needs: quick-check[\s\S]*?if: needs\.quick-check\.outputs\.desktop == 'true'[\s\S]*?runs-on: macos-15\n    timeout-minutes: 35/);
    assert.match(jobs, /desktop-check:[\s\S]*?cargo clippy --manifest-path desktop\/src-tauri\/Cargo\.toml[\s\S]*?cargo test --manifest-path desktop\/src-tauri\/Cargo\.toml/);
    assert.match(jobs, /desktop-check-windows:[\s\S]*?needs: quick-check[\s\S]*?if: needs\.quick-check\.outputs\.desktop == 'true'[\s\S]*?runs-on: windows-2025\n    timeout-minutes: 30/);
    assert.match(jobs, /desktop-check-windows:[\s\S]*?cargo clippy --manifest-path desktop\/src-tauri\/Cargo\.toml --all-targets -- -D warnings/);
    assert.match(jobs, /fetch-depth: 2\n          persist-credentials: false/);
    assert.match(jobs, /node-version: "24\.x"/);
    assert.match(jobs, /node-version: "22\.16\.0"\n          package-manager-cache: false/);
    assert.equal(jobs.match(/persist-credentials: false/g)?.length, 7);
    assert.doesNotMatch(jobs, /test:webui --|npm run (?:verify(?=\s|$)|ci\b|test:node\b)|build-release|upload-artifact|fetch-depth: 0|git\s+fetch|\bsecrets\./);
  });

  it("desktop-release runs only for release events; daily PR and push never build installers", () => {
    const workflow = readFileSync(join(repoRoot, ".github/workflows/desktop-release.yml"), "utf8");
    const trigger = workflow.split("\npermissions:\n")[0];
    assert.match(trigger, /^on:\n  workflow_dispatch:\n/m);
    assert.match(trigger, /^  push:\n    tags:\n      - "v\*"$/m);
    assert.doesNotMatch(workflow, /pull_request/);
  });

  it("CI verifies complete static contracts, sharded cloud Node suite, Knowledge V2, probes and builds without local history", () => {
    const content = readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8");
    for (const gate of [
      "check:imports",
      "typecheck",
      "validate:skill",
      "verify:upgrade-window",
      "scan:sensitive",
      "behavior:eval",
      "docs:build",
      "probes",
      "test:knowledge-v2",
      "test:webui",
      "webui:build",
    ]) {
      assert.ok(content.includes(`npm run ${gate}`), `missing ${gate} gate`);
    }
    for (const scriptGate of [
      "scripts/generate-command-reference.js --check",
      "scripts/validate-schema-boundary.js",
      "scripts/validate-release-closure.js",
      "scripts/github-ci.mjs plan",
      "scripts/github-ci.mjs node-suite --shard ${{ matrix.shard }} --total-shards 4",
      "scripts/github-ci.mjs windows-suite",
      "scripts/github-ci.mjs summary",
    ]) {
      assert.ok(content.includes(scriptGate), `missing ${scriptGate} script gate`);
    }
    assert.match(content, /npm ci --ignore-scripts/);
    assert.match(content, /node --test[\s\S]*test\/cli-compatibility\.test\.js/);
    for (const suite of ["cli-strict-input", "cli-envelope-single-shape", "release-gateways", "release-workflow", "github-ci-routing"]) {
      assert.ok(content.includes(`test/${suite}.test.js`), `missing ${suite} suite`);
    }
    assert.match(content, /node-version: "22\.16\.0"[\s\S]*node scripts\/knowledge-v2\/validate\.js/);
    assert.doesNotMatch(content, /release-install-upgrade|upgrade-matrix|playwright.*install|test\/\*/);
    assert.doesNotMatch(content, /scripts\/verify-windows-scripts\.mjs/, "retired Windows script verifier must not return to CI");
  });
});
