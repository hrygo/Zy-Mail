import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after } from "node:test";

import {
  analyzeDependencyGraph,
  buildAdjacency,
  extractModuleReferences,
  findApprovalGrantChain,
  findUnplannedLegacyFiles,
  formatReport,
  tokenize,
} from "../scripts/lib/architecture-gate.js";
import {
  HEADLESS_CONTAINER_PATH,
  UI_CONTAINER_PATH,
  classifyFile,
  isApprovalGrantModule,
} from "../scripts/lib/architecture-policy.js";

// Static gate tests never import src/ modules; the isolated HOME/ZYMAIL_HOME is
// still set before anything else so a future fixture that does import src/ can
// never touch real runtime data.
const repoRoot = resolve(import.meta.dirname, "..");
const checkScript = join(repoRoot, "scripts/check-imports.js");
const sandbox = mkdtempSync(join(tmpdir(), "zymail-check-imports-test-"));
const previousHome = process.env.HOME;
const previousZymailHome = process.env.ZYMAIL_HOME;
process.env.HOME = join(sandbox, "home");
process.env.ZYMAIL_HOME = join(sandbox, "home", ".zymail");
mkdirSync(process.env.HOME, { recursive: true });
after(() => {
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  if (previousZymailHome === undefined) delete process.env.ZYMAIL_HOME; else process.env.ZYMAIL_HOME = previousZymailHome;
  rmSync(sandbox, { recursive: true, force: true });
});

function joinLines(...lines) { return lines.join("\n"); }

function writeFixture(name, files) {
  const root = join(sandbox, name);
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(root, relativePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

function violationsFor(result, code, file = null) {
  return result.violations.filter((violation) => violation.code === code
    && (file === null || violation.file === file));
}

function assertViolation(result, code, file, expectation = {}) {
  const matches = violationsFor(result, code, file);
  assert.ok(matches.length > 0, `expected ${code} from ${file}; got ${JSON.stringify(result.violations.map((v) => [v.code, v.file]))}`);
  if (expectation.chainIncludes) {
    assert.ok(matches.some((violation) => expectation.chainIncludes.every((part) => violation.chain?.includes(part))),
      `expected a ${code} chain containing ${expectation.chainIncludes.join(" -> ")}: ${JSON.stringify(matches.map((v) => v.chain))}`);
  }
  return matches;
}

const ALLOWED_FIXTURE = {
  "src/domain/model/helper.js": "export const helper = 'domain';\n",
  "src/domain/model/rules.js": joinLines(
    "import { createHash } from 'node:crypto';",
    "import { URL } from 'node:url';",
    "import { helper } from './helper.js';",
    "export function digest(value) { return createHash('sha256').update(value).digest('hex'); }",
    "export { helper };",
    "export const url = URL;",
  ),
  "src/domain/model/clean-text.js": joinLines(
    "// import Fastify from 'fastify';",
    "/* import Database from 'node:sqlite'; */",
    "export const SQLITE_PROBE = \"import('node:sqlite').then((m) => m)\";",
    "export const template = `import('fastify')`;",
    "export const pattern = /import\\s+[\"']fastify[\"']/;",
    "export const comment = 'process.argv';",
    "export const safe = process.env.NODE_ENV;",
  ),
  "src/application/mail/list.js": joinLines(
    "import { digest } from '../../domain/model/rules.js';",
    "import { strict as assert } from 'node:assert';",
    "export function list() { assert.equal(typeof digest('x'), 'string'); return []; }",
  ),
  "src/application/draft/approve-draft.js": joinLines(
    "export function createApproveDraftUseCase() { return { name: 'ApproveDraft', execute: async () => ({}) }; }",
    "export const approve = true;",
  ),
  "src/infrastructure/sqlite/store.js": joinLines(
    "import { DatabaseSync } from 'node:sqlite';",
    "import { request } from 'undici';",
    "import { digest } from '../../domain/model/rules.js';",
    "export const store = { DatabaseSync, request, digest };",
  ),
  "src/adapters/shared/format.js": "export const format = (value) => String(value);\n",
  "src/adapters/cli/presenter.js": "export const present = (value) => value;\n",
  "src/adapters/cli/command.js": joinLines(
    "import { list } from '../../application/mail/list.js';",
    "import { digest } from '../../domain/model/rules.js';",
    "import { present } from './presenter.js';",
    "import { format } from '../shared/format.js';",
    "export const output = { present, format, digest, list };",
  ),
  "src/adapters/sidecar/server.js": joinLines(
    "import { list } from '../../application/mail/list.js';",
    "import { format } from '../shared/format.js';",
    "export const server = { list, format };",
  ),
  "src/composition/headless-container.js": joinLines(
    "import { helper } from '../domain/model/rules.js';",
    "import { list } from '../application/mail/list.js';",
    "import { store } from '../infrastructure/sqlite/store.js';",
    "export const headless = { helper, list, store };",
  ),
  "src/composition/ui-container.js": joinLines(
    "import { createApproveDraftUseCase } from '../application/draft/approve-draft.js';",
    "import { headless } from './headless-container.js';",
    "export const ui = { createApproveDraftUseCase, headless };",
  ),
  "packages/dsh-mail/src/helper.mjs": "export const helper = 1;\n",
  "packages/dsh-mail/src/index.mjs": joinLines(
    "import { readFileSync } from 'node:fs';",
    "import { helper } from './helper.mjs';",
    "import zymail from 'zymail';",
    "export const runtime = { readFileSync, helper, zymail };",
  ),
  "packages/dsh-mail/client.js": "const React = require('react');\nexport const client = { React };\n",
  "bin/zy-mail.js": joinLines(
    "import { helper } from '../src/domain/model/rules.js';",
    "export const entry = { argv: process.argv, helper };",
  ),
};

const VIOLATION_FIXTURE = {
  // Shared local targets so layer rules are tested independently of resolution.
  "src/domain/x.js": "export const x = 1;\n",
  "src/application/x.js": "export const x = 1;\n",
  "src/infrastructure/x.js": "export const x = 1;\n",
  "src/adapters/cli/x.js": "export const x = 1;\n",
  "src/adapters/sidecar/x.js": "export const x = 1;\n",
  "src/services/x.js": "export const x = 1;\n",
  "src/application/draft/approve-draft.js": "export const approveDraft = () => ({});\n",
  // domain
  "src/domain/bad-external.js": "import fastify from 'fastify';\nexport const plugin = fastify;\n",
  "src/domain/bad-sqlite.js": "import { DatabaseSync } from 'node:sqlite';\nexport const db = DatabaseSync;\n",
  "src/domain/bad-fs.js": "import { readFileSync } from 'node:fs';\nexport const read = readFileSync;\n",
  "src/domain/bad-layer.js": "export { x } from '../infrastructure/x.js';\n",
  "src/domain/bad-dynamic.js": "export async function load(name) { return import(name); }\n",
  "src/domain/bad-argv.js": "export const args = process.argv;\n",
  "src/domain/bad-missing.js": "import './missing-module.js';\n",
  // application
  "src/application/bad-fastify.js": "import Fastify from 'fastify';\nexport const app = Fastify;\n",
  "src/application/bad-external.js": "import axios from 'axios';\nexport const http = axios;\n",
  "src/application/bad-fs.js": "import { readFile } from 'node:fs/promises';\nexport const read = readFile;\n",
  "src/application/bad-adapter.js": "export { x } from '../adapters/cli/x.js';\n",
  "src/application/bad-infrastructure.js": "import { x } from '../infrastructure/x.js';\nexport const y = x;\n",
  "src/application/bad-argv.js": "export const args = process.argv.slice(2);\n",
  "src/application/bad-dynamic.js": "export async function load(name) { return import(name); }\n",
  "src/application/bad-http.js": "export function handle() { return new Response('ok'); }\n",
  // infrastructure
  "src/infrastructure/bad-application.js": "import { x } from '../application/x.js';\nexport const y = x;\n",
  "src/infrastructure/bad-adapter.js": "import { x } from '../adapters/cli/x.js';\nexport const y = x;\n",
  "src/infrastructure/bad-composition.js": "import { headless } from '../composition/headless-container.js';\nexport const y = headless;\n",
  "src/infrastructure/bad-fastify.js": "import Fastify from 'fastify';\nexport const app = Fastify;\n",
  // adapters
  "src/adapters/cli/bad-cross.js": "import { x } from '../sidecar/x.js';\nexport const y = x;\n",
  "src/adapters/sidecar/bad-cross.js": "import { x } from '../cli/x.js';\nexport const y = x;\n",
  "src/adapters/cli/bad-infrastructure.js": "import { x } from '../../infrastructure/x.js';\nexport const y = x;\n",
  "src/adapters/cli/bad-approval.js": "import { approveDraft } from '../../application/draft/approve-draft.js';\nexport const grant = approveDraft;\n",
  // composition
  "src/composition/bad-argv.js": "export const args = process.argv;\n",
  "src/composition/bad-fastify.js": "import Fastify from 'fastify';\nexport const app = Fastify;\n",
  "src/composition/bad-adapter.js": "import { x } from '../adapters/cli/x.js';\nexport const y = x;\n",
  "src/composition/extra.js": "import { approveDraft } from '../application/draft/approve-draft.js';\nexport const grant = approveDraft;\n",
  "src/composition/headless-container.js": "import { approveDraft } from '../application/draft/approve-draft.js';\nexport const headless = { approveDraft };\n",
  "src/composition/ui-container.js": "import { approveDraft } from '../application/draft/approve-draft.js';\nexport const ui = { approveDraft };\n",
  "src/composition/headless/loader.js": "import { ui } from '../ui-container.js';\nexport const loader = ui;\n",
  // dsh-mail production sources
  "packages/dsh-mail/src/bad-sqlite.mjs": "import { DatabaseSync } from 'node:sqlite';\nexport const db = DatabaseSync;\n",
  "packages/dsh-mail/src/bad-sqlite-package.mjs": "import Database from 'better-sqlite3';\nexport const db = Database;\n",
  "packages/dsh-mail/src/bad-deep-application.mjs": "import { x } from '../../../src/application/x.js';\nexport const y = x;\n",
  "packages/dsh-mail/src/bad-deep-sidecar.mjs": "import { x } from '../../../src/adapters/sidecar/x.js';\nexport const y = x;\n",
  "packages/dsh-mail/src/bad-zymail-subpath.mjs": "import { x } from 'zymail/src/application/x.js';\nexport const y = x;\n",
  // transitive headless reachability via the CLI entry and a tooling helper
  "scripts/helper.js": "import { approveDraft } from '../src/application/draft/approve-draft.js';\nexport const helper = approveDraft;\n",
  "bin/zy-mail.js": "import { helper } from '../scripts/helper.js';\nexport const entry = helper;\n",
};

test("the repository passes the gate with zero violations and complete legacy classification", () => {
  const result = analyzeDependencyGraph({ root: repoRoot });
  assert.equal(result.ok, true, formatReport(result));
  assert.deepEqual(result.violations, []);
  assert.ok(result.stats.files > 1000, `expected the whole repository, scanned ${result.stats.files}`);
  assert.ok(result.stats.edges > 5000, `expected a real dependency graph, got ${result.stats.edges} edges`);
  assert.ok(result.stats.filesByLayer.domain >= 8);
  assert.ok(result.stats.filesByLayer.application >= 1);
  assert.ok(result.stats.filesByLayer.composition >= 2);
  assert.ok(result.stats.filesByLayer["dsh-mail"] >= 10);
  assert.deepEqual(findUnplannedLegacyFiles(result), [], "every legacy src/ file must have a planned layer");

  // The skeleton paths classify into their target layers.
  for (const file of [
    "src/domain/ports/mail-store-port.js",
    "src/domain/ports/draft-store-port.js",
    "src/domain/ports/coremail-gateway-port.js",
    "src/domain/ports/keychain-port.js",
    "src/domain/ports/auth-broker-port.js",
    "src/domain/ports/approval-authority-port.js",
    "src/domain/ports/pipeline-cursor-port.js",
  ]) assert.equal(classifyFile(file).layer, "domain", file);
  assert.equal(classifyFile("src/application/draft/approve-draft.js").layer, "application");
  assert.equal(classifyFile("src/composition/headless-container.js").layer, "composition");
  assert.equal(classifyFile("src/composition/ui-container.js").layer, "composition");
  assert.equal(classifyFile("packages/dsh-mail/src/index.mjs").layer, "dsh-mail");
  assert.equal(classifyFile("packages/dsh-mail/test/index.test.mjs").layer, "test");

  // Only the UI composition root imports any approval-grant module in the repository.
  const grantImporters = [...new Set(result.edges
    .filter((edge) => edge.to && isApprovalGrantModule(edge.to))
    .map((edge) => edge.from))];
  assert.deepEqual(grantImporters, [UI_CONTAINER_PATH]);
  assert.equal(HEADLESS_CONTAINER_PATH, "src/composition/headless-container.js");

  // The UI root reaches the grant use case; the headless root does not.
  // Same adjacency the gate uses: the explicit `zy-mail webui` UI-launcher
  // edge (CLI → protected webui server) is exempt from headless reachability.
  const adjacency = buildAdjacency(result.edges);
  assert.ok(findApprovalGrantChain(adjacency, UI_CONTAINER_PATH));
  assert.equal(findApprovalGrantChain(adjacency, HEADLESS_CONTAINER_PATH), null);
  for (const root of ["bin/zy-mail.js", "packages/dsh-mail/src/index.mjs"]) {
    assert.equal(findApprovalGrantChain(adjacency, root), null, root);
  }
  // Without the allowlisted launcher edge the CLI would reach the grant: the
  // exception is exactly one edge, not a blanket headless exemption.
  assert.ok(result.edges.some((edge) => edge.from === "src/adapters/cli/commands/system.js"
    && edge.to === "src/webui/server.js"), "the UI launcher edge exists");
});

test("scanner understands import/export-from, dynamic imports and ignores text lookalikes", () => {
  const source = joinLines(
    "import def, { a as b } from './a.js';",
    "import './side-effect.js';",
    "export * from './star.js';",
    "export { x as y } from './named.js';",
    "export const local = 1;",
    "const lazy = () => import('./lazy.js');",
    "const expr = (name) => import(name);",
    "const concat = (name) => import('./dir/' + name);",
    "const probe = \"import('ignored.js')\";",
    "// import 'commented.js';",
    "/* export * from 'commented-export.js'; */",
    "const regex = /import\\s+['\"]regex.js['\"]/;",
  );
  const references = extractModuleReferences(tokenize(source));
  assert.deepEqual(references.map((reference) => [reference.kind, reference.specifier ?? null]), [
    ["import", "./a.js"],
    ["import", "./side-effect.js"],
    ["export", "./star.js"],
    ["export", "./named.js"],
    ["dynamic-import", "./lazy.js"],
    ["dynamic-import", null],
    ["dynamic-import", null],
  ]);
  assert.equal(references.at(-1).unresolved, true);
  assert.equal(references.at(-2).unresolved, true);
  const lines = extractModuleReferences(tokenize("const x = 1;\n\nimport { y } from './line3.js';\n"));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].line, 3);
  assert.deepEqual(extractModuleReferences(tokenize("// import x from 'a.js';\nconst s = 'import x from \"b.js\"';\n")), []);
  assert.equal(tokenize("const SQLITE_PROBE = \"import('node:sqlite')\";").some((token) => token.type === "identifier" && token.value === "import"), false);
});

test("allowed dependency edges produce zero violations (positive fixture)", () => {
  const root = writeFixture("allowed", ALLOWED_FIXTURE);
  const result = analyzeDependencyGraph({ root });
  assert.deepEqual(result.violations, [], formatReport(result));
  assert.equal(result.ok, true);
  // The exported-from edges were really parsed.
  assert.ok(result.edges.some((edge) => edge.from === "src/adapters/cli/command.js" && edge.to === "src/application/mail/list.js"));
  assert.ok(result.edges.some((edge) => edge.from === "src/composition/ui-container.js" && edge.to === "src/application/draft/approve-draft.js"));
  assert.ok(result.edges.some((edge) => edge.from === "packages/dsh-mail/src/index.mjs" && edge.specifier === "zymail"));
  assert.equal(result.stats.filesByLayer.legacy ?? 0, 0);
});

test("negative fixture: every cross-layer matrix breach is rejected with a stable code and chain", () => {
  const root = writeFixture("violations", VIOLATION_FIXTURE);
  const result = analyzeDependencyGraph({ root });
  assert.equal(result.ok, false);

  // domain: zero external/framework/outer dependencies, no argv, no unresolved dynamic import
  for (const file of ["src/domain/bad-external.js", "src/domain/bad-sqlite.js", "src/domain/bad-fs.js"]) {
    assertViolation(result, "DOMAIN_EXTERNAL_DEPENDENCY", file);
  }
  assertViolation(result, "DOMAIN_LAYER_ESCAPE", "src/domain/bad-layer.js", { chainIncludes: ["src/infrastructure/x.js"] });
  assertViolation(result, "DOMAIN_PROCESS_ARGV", "src/domain/bad-argv.js");
  assertViolation(result, "UNRESOLVED_DYNAMIC_IMPORT", "src/domain/bad-dynamic.js");
  assertViolation(result, "UNRESOLVED_LOCAL_IMPORT", "src/domain/bad-missing.js");

  // application: no fastify/HTTP framework, no argv, no outer layers, no unresolved dynamics
  assertViolation(result, "APPLICATION_HTTP_FRAMEWORK", "src/application/bad-fastify.js");
  for (const file of ["src/application/bad-external.js", "src/application/bad-fs.js"]) {
    assertViolation(result, "APPLICATION_EXTERNAL_DEPENDENCY", file);
  }
  assertViolation(result, "APPLICATION_LAYER_ESCAPE", "src/application/bad-adapter.js", { chainIncludes: ["src/adapters/cli/x.js"] });
  assertViolation(result, "APPLICATION_LAYER_ESCAPE", "src/application/bad-infrastructure.js", { chainIncludes: ["src/infrastructure/x.js"] });
  assertViolation(result, "APPLICATION_PROCESS_ARGV", "src/application/bad-argv.js");
  assertViolation(result, "UNRESOLVED_DYNAMIC_IMPORT", "src/application/bad-dynamic.js");
  assertViolation(result, "APPLICATION_HTTP_REQUEST_RESPONSE", "src/application/bad-http.js");

  // infrastructure: no application/adapters/composition, no delivery framework
  for (const [file, target] of [
    ["src/infrastructure/bad-application.js", "src/application/x.js"],
    ["src/infrastructure/bad-adapter.js", "src/adapters/cli/x.js"],
    ["src/infrastructure/bad-composition.js", "src/composition/headless-container.js"],
  ]) assertViolation(result, "INFRASTRUCTURE_LAYER_ESCAPE", file, { chainIncludes: [target] });
  assertViolation(result, "INFRASTRUCTURE_HTTP_FRAMEWORK", "src/infrastructure/bad-fastify.js");

  // adapters: no cross-adapter calls, no infrastructure
  assertViolation(result, "ADAPTER_CROSS_IMPORT", "src/adapters/cli/bad-cross.js", { chainIncludes: ["src/adapters/sidecar/x.js"] });
  assertViolation(result, "ADAPTER_CROSS_IMPORT", "src/adapters/sidecar/bad-cross.js", { chainIncludes: ["src/adapters/cli/x.js"] });
  assertViolation(result, "ADAPTER_LAYER_ESCAPE", "src/adapters/cli/bad-infrastructure.js", { chainIncludes: ["src/infrastructure/x.js"] });

  // composition: no argv, no fastify request objects, no adapter imports
  assertViolation(result, "COMPOSITION_PROCESS_ARGV", "src/composition/bad-argv.js");
  assertViolation(result, "COMPOSITION_HTTP_FRAMEWORK", "src/composition/bad-fastify.js");
  assertViolation(result, "COMPOSITION_LAYER_ESCAPE", "src/composition/bad-adapter.js", { chainIncludes: ["src/adapters/cli/x.js"] });

  // dsh-mail: no SQLite (built-in or package), no deep repository / zymail imports
  for (const file of ["packages/dsh-mail/src/bad-sqlite.mjs", "packages/dsh-mail/src/bad-sqlite-package.mjs"]) {
    assertViolation(result, "DSH_MAIL_SQLITE_IMPORT", file);
  }
  for (const [file, target] of [
    ["packages/dsh-mail/src/bad-deep-application.mjs", "src/application/x.js"],
    ["packages/dsh-mail/src/bad-deep-sidecar.mjs", "src/adapters/sidecar/x.js"],
    ["packages/dsh-mail/src/bad-zymail-subpath.mjs", "zymail/src/application/x.js"],
  ]) assertViolation(result, "DSH_MAIL_DEEP_INTERNAL_IMPORT", file, { chainIncludes: [target] });

  // approval grants: only ui-container may import; headless roots can never reach it
  for (const file of ["src/composition/extra.js", "src/composition/headless-container.js", "src/adapters/cli/bad-approval.js", "scripts/helper.js"]) {
    assertViolation(result, "APPROVAL_GRANT_ESCAPE", file);
  }
  assert.equal(violationsFor(result, "APPROVAL_GRANT_ESCAPE", "src/composition/ui-container.js").length, 0);
  assertViolation(result, "HEADLESS_APPROVAL_GRANT_REACHABLE", "src/composition/headless-container.js",
    { chainIncludes: ["src/composition/headless-container.js", "src/application/draft/approve-draft.js"] });
  assertViolation(result, "HEADLESS_APPROVAL_GRANT_REACHABLE", "src/adapters/cli/bad-approval.js");
  assertViolation(result, "HEADLESS_APPROVAL_GRANT_REACHABLE", "bin/zy-mail.js",
    { chainIncludes: ["bin/zy-mail.js", "scripts/helper.js", "src/application/draft/approve-draft.js"] });
  assertViolation(result, "HEADLESS_APPROVAL_GRANT_REACHABLE", "src/composition/headless/loader.js",
    { chainIncludes: ["src/composition/headless/loader.js", "src/composition/ui-container.js", "src/application/draft/approve-draft.js"] });
  assertViolation(result, "HEADLESS_UI_CONTAINER_IMPORT", "src/composition/headless/loader.js");
  assert.equal(violationsFor(result, "HEADLESS_APPROVAL_GRANT_REACHABLE", "src/composition/ui-container.js").length, 0);

  // formatReport exposes the violation chain; the CLI turns the same tree into exit 1
  const report = formatReport(result);
  assert.match(report, /DOMAIN_EXTERNAL_DEPENDENCY/);
  assert.match(report, /HEADLESS_APPROVAL_GRANT_REACHABLE/);
  assert.match(report, /chain: .*src\/application\/draft\/approve-draft\.js/);
});

test("CLI blocks a violating fixture (exit 1) and accepts the clean repository (exit 0)", () => {
  const violationRoot = writeFixture("violations", VIOLATION_FIXTURE);
  const failed = spawnSync(process.execPath, [checkScript, "--root", violationRoot], {
    cwd: repoRoot, encoding: "utf8",
  });
  assert.equal(failed.status, 1, failed.stderr || failed.stdout);
  assert.match(failed.stderr, /Clean Architecture dependency gate/);
  assert.match(failed.stderr, /DOMAIN_EXTERNAL_DEPENDENCY/);
  assert.match(failed.stderr, /chain: src\/domain\/bad-external\.js -> fastify/);
  assert.match(failed.stderr, /violation\(s\)/);

  const json = spawnSync(process.execPath, [checkScript, "--root", violationRoot, "--json"], {
    cwd: repoRoot, encoding: "utf8",
  });
  assert.equal(json.status, 1, json.stderr);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.ok, false);
  assert.ok(payload.violations.some((violation) => violation.code === "ADAPTER_CROSS_IMPORT"));

  const clean = spawnSync(process.execPath, [checkScript], {
    cwd: repoRoot, encoding: "utf8",
  });
  assert.equal(clean.status, 0, clean.stderr || clean.stdout);
  assert.match(clean.stdout, /All imports OK/);
  assert.match(clean.stdout, /0 violations/);

  const allowed = spawnSync(process.execPath, [checkScript, "--root", writeFixture("allowed", ALLOWED_FIXTURE)], {
    cwd: repoRoot, encoding: "utf8",
  });
  assert.equal(allowed.status, 0, allowed.stderr || allowed.stdout);
  assert.match(allowed.stdout, /All imports OK/);
});
