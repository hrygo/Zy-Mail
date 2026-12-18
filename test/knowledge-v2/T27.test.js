/**
 * T27 - the retired runtime, routes and tables stay retired.
 *
 * The claim is negative, which is the hard kind: the old knowledge, candidate,
 * capability, shadow, projection and migration-control machinery must be gone
 * from every entry point, and the 38-table controlled work area must be gone
 * from the database. A deletion is easy to half-do -- a leftover import in a
 * probe, a client helper still building a dead URL, a route still assembled
 * from a service that reads a table that no longer exists -- so each assertion
 * here reads the real thing rather than a document about it:
 *
 *   - a fresh install goes through `initSchema`, then start/search/export/doctor
 *     still report the seven-table epoch afterwards;
 *   - no runtime file names a retired table outside the offline importer, and
 *     every relative import in the runtime resolves to a file that exists;
 *   - the knowledge/workspace/service module sets contain no import cycle;
 *   - the built WebUI server matches the per-route disposition recorded for
 *     T27, and no runtime front-end module builds a retired URL.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RUNTIME_ROOTS = ["src", "scripts", "bin", "webui/src"];
const RETIRED_TABLE_WHITELIST = ["src/migration-v2/", "src/db/migrations/definitions.js"];
const RETIRED_MODULES = [
  "src/services/knowledge-find.js",
  "src/workspace/auto-apply-shadow.js",
  "src/workspace/candidates.js",
  "src/workspace/capabilities.js",
  "src/workspace/catalog.js",
  "src/workspace/evidence.js",
  "src/workspace/idempotency.js",
  "src/workspace/jobs.js",
  "src/workspace/knowledge-graph.js",
  "src/workspace/knowledge.js",
  "src/workspace/migration-control.js",
  "src/workspace/overview.js",
  "src/workspace/projection.js",
  "src/workspace/search.js",
  "src/workspace/source-reference-resolver.js",
  "src/workspace/source-snapshot.js",
];

// `node --test test/knowledge-v2/T27.test.js` is the task's own command, and it
// does not set ZYMAIL_HOME. This file builds a real WebUI server, so the process
// is pointed at a temporary root before any project module is imported. When a
// caller already chose a root (the knowledge-v2 runner), that choice stands.
const ownsHome = !process.env.ZYMAIL_HOME;
if (ownsHome) process.env.ZYMAIL_HOME = mkdtempSync(join(tmpdir(), "zymail-t27-"));
after(() => {
  if (ownsHome && process.env.ZYMAIL_HOME) rmSync(process.env.ZYMAIL_HOME, { recursive: true, force: true });
});

const { createDatabase } = await import("../../src/db/driver.js");
const { initSchema } = await import("../../src/db/index.js");
const {
  KNOWLEDGE_V2_TABLES,
  SCHEMA_V2_TABLE_COUNT,
  readSchemaState,
  verifySchemaV2,
} = await import("../../src/db/schema-v2.js");
const { createTermService } = await import("../../src/knowledge/terms.js");
const { createSearchService } = await import("../../src/knowledge/search.js");
const { createWriteService } = await import("../../src/knowledge/write.js");
const { createExportService } = await import("../../src/knowledge/export.js");
const { createPrincipal } = await import("../../src/knowledge/policy.js");
const { runDoctorChecks } = await import("../../src/doctor/index.js");
const { buildWebuiServer } = await import("../../src/webui/server.js");

const PRINCIPAL = createPrincipal({
  principal_id: "t27",
  kind: "human",
  scopes: ["personal"],
  capabilities: ["knowledge_read", "knowledge_write"],
  session: { authenticated: true },
  clearance: "restricted",
});

function walkFiles(root, { extensions = [".js", ".mjs", ".cjs", ".ts", ".tsx"] } = {}) {
  const out = [];
  const start = resolve(REPO_ROOT, root);
  if (!existsSync(start)) return out;
  const visit = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".git" || entry === "dist") continue;
      const full = join(dir, entry);
      const info = statSync(full);
      if (info.isDirectory()) visit(full);
      else if (extensions.some((extension) => entry.endsWith(extension))) out.push(full);
    }
  };
  visit(start);
  return out.sort();
}

function repositoryPath(absolute) {
  return relative(REPO_ROOT, absolute).split(sep).join("/");
}

/** Every module specifier a file imports, statically or dynamically. */
function importSpecifiers(source) {
  const specs = [];
  const patterns = [
    /\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(source)) !== null) specs.push(match[1]);
  }
  return specs;
}

function resolvesFrom(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.json`,
    join(base, "index.js"),
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ];
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile()) ?? null;
}

function freshInstall() {
  const db = createDatabase(":memory:");
  initSchema(db);
  return db;
}

function assertSevenTableEpoch(db, moment) {
  const state = readSchemaState(db);
  assert.equal(state.state, "v2", `${moment}: schema epoch drifted to ${state.state}`);
  const verified = verifySchemaV2(db);
  assert.equal(verified.ok, true, `${moment}: ${verified.problems.join("; ")}`);
  assert.equal(verified.tables, SCHEMA_V2_TABLE_COUNT, `${moment}: table count moved`);
  for (const table of KNOWLEDGE_V2_TABLES) {
    assert.ok(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
      `${moment}: knowledge table ${table} is missing`,
    );
  }
  const virtual = db.prepare("SELECT name FROM sqlite_master WHERE sql IS NOT NULL AND UPPER(sql) LIKE '%VIRTUAL TABLE%'").all();
  assert.deepEqual(virtual.map((row) => row.name), [], `${moment}: a shadow index came back`);
  return verified;
}

function writeOneEntry(db) {
  const written = createWriteService({ db, randomBytes }).execute({
    principal: PRINCIPAL,
    commands: [{
      request_id: "req_t27_export",
      scope_id: "personal",
      action: "create",
      title: "T27 导出夹具",
      claim: "用于验证导出路径仍然只读七张知识表",
      document: {
        schema_version: 1,
        blocks: [{ id: "bk_1", kind: "paragraph", text: "导出正文", citation_ids: [] }],
      },
      citations: [],
      kind: "fact",
      sensitivity: "normal",
      capture_context: { mode: "explicit_agent" },
    }],
  }).results[0];
  return written;
}

describe("T27 the retired runtime stays retired", () => {
  it("a fresh install still answers start, search, export and doctor with seven knowledge tables", async () => {
    const db = freshInstall();
    try {
      // Startup: the real fresh-install path, then the epoch question.
      assertSevenTableEpoch(db, "after fresh install");

      // Search: the real V2 service, not a hand-rolled SQL stand-in.
      const search = createSearchService({ db, index: createTermService({ db }) });
      const searched = search.search({ principal: PRINCIPAL, scope_id: "personal", purpose: "browse", limit: 5 });
      assert.equal(searched.schema_version, 2);
      assert.deepEqual(searched.items, []);
      assertSevenTableEpoch(db, "after search");

      // Export: a real entry through the real writer, then the real renderer.
      const entry = writeOneEntry(db);
      assert.equal(entry.outcome, "created");
      const exported = await createExportService({ db, randomBytes }).exportRevision({
        scope_id: "personal",
        principal_id: "t27",
        entry_id: entry.entry_id,
        revision_id: entry.revision_id,
        format: "markdown",
      });
      assert.ok(exported.result?.content_hash, "the export names the revision it rendered");
      assertSevenTableEpoch(db, "after export");

      // Doctor: the epoch-2 store check, with the browser probe stubbed out.
      const report = runDoctorChecks({ workspaceDb: db, browserReadyImpl: () => true });
      const store = report.checks.find((check) => check.id === "knowledge.store");
      assert.ok(store, "the doctor still reports the knowledge store");
      assert.equal(store.status, "healthy", JSON.stringify(store.details ?? store.message));
      assert.equal(store.details.schema_state, "v2");
      assert.deepEqual(store.details.missing_triggers, []);
      assertSevenTableEpoch(db, "after doctor");
    } finally {
      db.close();
    }
  });

/**
 * Does this source put a retired table name to use as a table?
 *
 * A bare word is not evidence: several retired table names are also field
 * names in the current contract (`evidence_refs` is one), and reading those as
 * a resurrection of the old table turns the check into noise. A resurrection
 * is a name used where SQL identifiers live, so the name has to appear in a
 * statement -- on its own line or within the two lines that precede it.
 */
const SQL_CONTEXT = /\b(?:select|insert|update|delete|from|join|create|drop|alter|table|index|trigger|view|pragma)\b/i;

function namesRetiredTableInSql(source, table) {
  const bare = new RegExp(`\\b${table}\\b`);
  const asProperty = new RegExp(`\\.\\s*${table}\\b`);
  const opensStatement = /(?:\bfrom|\bjoin|\binto|\bupdate|\btable|\bindex)\s*$/i;
  const lines = source.split("\n");
  return lines.some((line, index) => {
    if (!bare.test(line) || asProperty.test(line)) return false;
    if (SQL_CONTEXT.test(line)) return true;
    // `FROM\n  evidence_refs` is still a statement; the keyword can sit on the
    // line above the name.
    return index > 0 && opensStatement.test(lines[index - 1]);
  });
}

  it("no runtime file names a retired table and no runtime import points at a retired module", () => {
    const retainedCore = JSON.parse(readFileSync(
      resolve(REPO_ROOT, "docs/plans/2026-10-03-knowledge-v2/evidence/retained-core-tables.json"),
      "utf8",
    ));
    const baseline = JSON.parse(readFileSync(
      resolve(REPO_ROOT, "docs/plans/2026-10-03-knowledge-v2/evidence/baseline-schema.json"),
      "utf8",
    )).tables.map((table) => table.name);
    // Four retired names are reused by the new seven, so a bare name is not a
    // failure -- only a name that epoch 2 does not also define.
    const reusable = new Set(KNOWLEDGE_V2_TABLES);
    const retiredTables = baseline
      .filter((name) => !retainedCore.includes(name) && name !== "sqlite_sequence" && !reusable.has(name))
      .sort();
    assert.ok(retiredTables.length > 25, `expected a large retired set, found ${retiredTables.length}`);

    const offences = [];
    for (const root of RUNTIME_ROOTS) {
      for (const file of walkFiles(root)) {
        const relativePath = repositoryPath(file);
        if (relativePath.includes(".test.") || relativePath.includes(".spec.")) continue;
        const source = readFileSync(file, "utf8");
        if (!RETIRED_TABLE_WHITELIST.some((prefix) => relativePath.startsWith(prefix))) {
          for (const table of retiredTables) {
            if (namesRetiredTableInSql(source, table)) offences.push(`${relativePath} names ${table}`);
          }
        }
        for (const specifier of importSpecifiers(source)) {
          if (!specifier.startsWith(".")) continue;
          const target = resolvesFrom(file, specifier);
          if (target && RETIRED_MODULES.includes(repositoryPath(target))) {
            offences.push(`${relativePath} imports the retired ${repositoryPath(target)}`);
          }
        }
      }
    }
    assert.deepEqual(offences, []);

    for (const module of RETIRED_MODULES) {
      assert.equal(existsSync(resolve(REPO_ROOT, module)), false, `${module} came back`);
    }
  });

  it("every runtime import resolves and the knowledge, workspace and service modules have no cycle", () => {
    const unresolved = [];
    const graph = new Map();
    for (const root of RUNTIME_ROOTS) {
      for (const file of walkFiles(root)) {
        const relativePath = repositoryPath(file);
        if (relativePath.includes(".test.") || relativePath.includes(".spec.")) continue;
        const source = readFileSync(file, "utf8");
        const deps = [];
        for (const specifier of importSpecifiers(source)) {
          if (!specifier.startsWith(".") || specifier.includes("${")) continue;
          const target = resolvesFrom(file, specifier);
          if (!target) unresolved.push(`${relativePath} -> ${specifier}`);
          else deps.push(target);
        }
        graph.set(file, deps);
      }
    }
    assert.deepEqual(unresolved, [], "a runtime import points at a file that does not exist");

    // Cycles are only asserted where T27 rewired the graph. The rest of the
    // repository has pre-existing cycles (for example constants ↔ spam
    // detector) that this task neither created nor owns.
    const scoped = new Map(
      [...graph].filter(([file]) => /src\/(?:knowledge|workspace|services)\//.test(repositoryPath(file))),
    );
    const colours = new Map();
    const cycles = [];
    const visit = (node, stack) => {
      colours.set(node, "grey");
      stack.push(node);
      for (const dep of scoped.get(node) ?? []) {
        if (!scoped.has(dep)) continue;
        if (colours.get(dep) === "grey") {
          cycles.push([...stack.slice(stack.indexOf(dep)), dep].map(repositoryPath).join(" -> "));
        } else if (!colours.has(dep)) {
          visit(dep, stack);
        }
      }
      stack.pop();
      colours.set(node, "black");
    };
    for (const node of scoped.keys()) if (!colours.has(node)) visit(node, []);
    assert.deepEqual(cycles, []);
  });

  it("the built WebUI server matches the recorded per-route disposition", async () => {
    const dispositions = JSON.parse(readFileSync(
      resolve(REPO_ROOT, "docs/reports/evidence/2026-10-03-knowledge-v2/T27/route-dispositions.json"),
      "utf8",
    ));
    assert.equal(dispositions.routes.length, 33, "the inventory has 33 workspace routes");

    const app = await buildWebuiServer({ openBrowser: false });
    try {
      const registered = (method, url) => app.hasRoute({ method, url });
      for (const route of dispositions.routes) {
        const key = `${route.method} ${route.path}`;
        if (route.final === "retained") {
          assert.equal(registered(route.method, route.path), true, `${key} is recorded as retained but not registered`);
        } else {
          assert.equal(registered(route.method, route.path), false, `${key} is recorded as ${route.final} but is still registered`);
        }
        if (route.http_replacement) {
          const [method, url] = route.http_replacement.split(" ");
          assert.equal(registered(method, url), true, `${key} names ${route.http_replacement}, which is not registered`);
        }
      }
      // The V2 knowledge surface itself is the replacement, so it has to exist.
      for (const [method, url] of [
        ["POST", "/api/knowledge/search"],
        ["POST", "/api/knowledge/read"],
        ["POST", "/api/knowledge/write"],
        ["GET", "/api/operations/:operation_id"],
        ["GET", "/api/workspace/situations"],
        ["POST", "/api/workspace/situations"],
      ]) {
        assert.equal(registered(method, url), true, `${method} ${url} should be registered`);
      }
    } finally {
      await app.close();
    }
  });

  it("no runtime front-end module builds a URL on the retired workspace surface", () => {
    const retiredPatterns = [
      /"\/api\/workspace\/review/,
      /"\/api\/workspace\/search/,
      /"\/api\/workspace\/projections/,
      /"\/api\/workspace\/candidates/,
      /"\/api\/workspace\/evidence/,
      /"\/api\/workspace\/exports/,
      /"\/api\/workspace\/sensitivity-decisions/,
      /"\/api\/workspace\/knowledge/,
      /"\/api\/workspace\/overview/,
      /"\/api\/workspace\/resources/,
      /"\/api\/workspace\/audit/,
    ];
    const offences = [];
    for (const file of walkFiles("webui/src")) {
      const relativePath = repositoryPath(file);
      if (relativePath.includes(".test.") || relativePath.includes(".spec.")) continue;
      const source = readFileSync(file, "utf8");
      for (const pattern of retiredPatterns) {
        if (pattern.test(source)) offences.push(`${relativePath} still builds ${pattern.source}`);
      }
    }
    assert.deepEqual(offences, []);
  });

  it("no runtime module validates against a retired contract fixture", () => {
    // The epoch-1 workspace contracts (`workspace-api-v1`, `workspace-domain-v1`,
    // the candidate/capability/shadow/projection/retrieval schemas) are kept as
    // fixed legacy fixtures under `contracts/`, which T27 allows. What is not
    // allowed is a runtime module validating against one -- that would make a
    // retired shape part of the live surface again.
    const retainedContracts = new Set([
      "action-items-v1",
      "agent-analysis-v1",
      "briefing-v2",
      "command-result-v1",
      "feishu-envelope-v2",
      "local-session-v1",
      "private-policy-manifest-v1",
      "product-profile-v1",
      "recipient-policy-v1",
      "skill-manifest-v1",
      "today-focus-v1",
    ]);
    const offences = [];
    for (const root of RUNTIME_ROOTS) {
      for (const file of walkFiles(root)) {
        const relativePath = repositoryPath(file);
        if (relativePath.includes(".test.") || relativePath.includes(".spec.")) continue;
        const source = readFileSync(file, "utf8");
        for (const match of source.matchAll(/\b(?:assertContract|validateContract|contractVersion)\(\s*"([a-z0-9-]+)"/g)) {
          if (!retainedContracts.has(match[1])) offences.push(`${relativePath} validates ${match[1]}`);
        }
      }
    }
    assert.deepEqual(offences, []);
  });
});
