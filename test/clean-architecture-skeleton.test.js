import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";

// Isolate runtime paths before any src/ module is loaded (AGENTS.md test isolation rule).
const repoRoot = resolve(import.meta.dirname, "..");
const sandbox = mkdtempSync(join(tmpdir(), "zymail-clean-arch-test-"));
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

const importRepo = (relativePath) => import(pathToFileURL(join(repoRoot, relativePath)).href);
const readRepo = (relativePath) => readFileSync(join(repoRoot, relativePath), "utf8");

function fakePort(descriptor, overrides = {}) {
  const implementation = {};
  for (const method of descriptor.methods) implementation[method] = async () => undefined;
  Object.assign(implementation, overrides);
  descriptor.assert(implementation);
  return implementation;
}

const CORE_PORTS = [
  ["MailStorePort", "mailStore"],
  ["DraftStorePort", "draftStore"],
  ["CoremailGatewayPort", "coremailGateway"],
  ["KeychainPort", "keychain"],
  ["AuthBrokerPort", "authBroker"],
  ["PipelineCursorPort", "pipelineCursor"],
];

test("core ports exist as zero-framework domain contracts with runtime validation", async () => {
  const ports = await importRepo("src/domain/ports/index.js");
  const requiredNames = [
    "MailStorePort", "DraftStorePort", "CoremailGatewayPort", "KeychainPort",
    "AuthBrokerPort", "ApprovalAuthorityPort", "PipelineCursorPort",
  ];
  for (const name of requiredNames) {
    const descriptor = ports[name];
    assert.ok(descriptor, `missing ${name}`);
    assert.equal(descriptor.name, name);
    assert.ok(descriptor.methods.length >= 2, `${name} should expose a meaningful contract`);
    assert.equal(Object.isFrozen(descriptor), true);
    assert.equal(Object.isFrozen(descriptor.methods), true);
    assert.equal(descriptor.isSatisfiedBy({}), false);
    assert.throws(() => descriptor.assert({}), /does not satisfy/);
    const implementation = Object.fromEntries(descriptor.methods.map((method) => [method, () => undefined]));
    assert.equal(descriptor.assert(implementation), implementation);
    assert.equal(descriptor.isSatisfiedBy(implementation), true);
  }
  assert.ok(ports.ApprovalAuthorityPort.methods.includes("grantApproval"));
  assert.ok(!ports.ApprovalEvidencePort.methods.includes("grantApproval"));
  assert.ok(ports.ApprovalEvidencePort.methods.includes("consumeApproval"));

  // Critical domain isolation shape: every domain import stays inside src/domain
  // or is a pure Node built-in; nothing reaches infrastructure/adapters.
  const { analyzeDependencyGraph } = await importRepo("scripts/lib/architecture-gate.js");
  const { isPureNodeBuiltin } = await importRepo("scripts/lib/architecture-policy.js");
  const result = analyzeDependencyGraph({ root: repoRoot });
  assert.deepEqual(result.violations, []);
  const domainEdges = result.edges.filter((edge) => edge.fromLayer === "domain");
  assert.ok(domainEdges.length > 0);
  for (const edge of domainEdges) {
    if (edge.local) assert.ok(edge.to.startsWith("src/domain/"), `${edge.from} -> ${edge.to}`);
    else assert.ok(isPureNodeBuiltin(edge.specifier), `${edge.from} -> ${edge.specifier}`);
  }
  for (const portFile of [
    "src/domain/ports/mail-store-port.js", "src/domain/ports/draft-store-port.js",
    "src/domain/ports/coremail-gateway-port.js", "src/domain/ports/keychain-port.js",
    "src/domain/ports/auth-broker-port.js", "src/domain/ports/approval-authority-port.js",
    "src/domain/ports/pipeline-cursor-port.js",
  ]) assert.ok(result.files.includes(portFile), portFile);
});

test("headless container wires shared ports but cannot assemble or accept ApproveDraft", async () => {
  const ports = await importRepo("src/domain/ports/index.js");
  const { createHeadlessContainer } = await importRepo("src/composition/headless-container.js");

  const wired = {};
  for (const [portName, key] of CORE_PORTS) wired[key] = fakePort(ports[portName]);
  const headless = createHeadlessContainer({ ports: wired });
  assert.equal(headless.kind, "headless");
  assert.deepEqual([...headless.capabilities].sort(), CORE_PORTS.map(([, key]) => key).sort());
  for (const [, key] of CORE_PORTS) assert.equal(headless.ports[key], wired[key]);
  assert.equal("approvalAuthority" in headless.ports, false);
  assert.equal("approveDraft" in headless, false);
  assert.deepEqual(headless.useCases, {});

  const draftStore = fakePort(ports.DraftStorePort);
  const approvalAuthority = fakePort(ports.ApprovalAuthorityPort);
  const stripped = createHeadlessContainer({ ports: { draftStore, approvalAuthority } });
  assert.equal("approvalAuthority" in stripped.ports, false, "headless must strip any approval authority passed by mistake");

  assert.throws(
    () => createHeadlessContainer({ useCases: { approveDraft: { name: "ApproveDraft", execute() {} } } }),
    /HeadlessContainer cannot register ApproveDraft/,
  );
  assert.throws(
    () => createHeadlessContainer({ useCases: { custom: { name: "ApproveDraft" } } }),
    /HeadlessContainer cannot register ApproveDraft/,
  );
  assert.throws(() => createHeadlessContainer({ ports: { draftStore: { getDraft: async () => null } } }), /DraftStorePort/);

  // Static proof: the module graph of the headless root never mentions the grant use case.
  const source = readRepo("src/composition/headless-container.js");
  assert.doesNotMatch(source, /approve-draft/u);
  assert.doesNotMatch(source, /ui-container/u);
  assert.doesNotMatch(source, /createApproveDraftUseCase/u);
});

test("ui container alone assembles ApproveDraft and grants only the bound current revision", async () => {
  const ports = await importRepo("src/domain/ports/index.js");
  const { createUiContainer } = await importRepo("src/composition/ui-container.js");
  const { createHeadlessContainer } = await importRepo("src/composition/headless-container.js");

  const contentHash = `sha256:${'a'.repeat(64)}`;
  const draft = { draftId: "dr_1", version: 2, currentRevisionId: "dv_1", status: "awaiting_confirmation" };
  const revision = { revisionId: "dv_1", draftId: "dr_1", revisionNo: 1, contentHash };
  const draftStore = fakePort(ports.DraftStorePort, {
    getDraft: async (draftId) => (draftId === draft.draftId ? draft : null),
    getRevision: async (revisionId) => (revisionId === revision.revisionId ? revision : null),
  });
  const binding = {
    draftId: "dr_1", revisionId: "dv_1", contentHash, contentDigest: "digest-1",
    policyFingerprint: "policy-1", forceRequired: false,
  };
  const granted = [];
  const approvalAuthority = fakePort(ports.ApprovalAuthorityPort, {
    describeCurrentBinding: async () => binding,
    grantApproval: async (input) => {
      granted.push(input);
      return { requestId: "req_1", ...input, status: "approved", approvedAt: "2026-12-20T00:00:00.000Z", approvedBy: input.actor };
    },
  });

  assert.throws(() => createUiContainer({ ports: { draftStore } }), /ApprovalAuthorityPort|approvalAuthority/);
  assert.throws(() => createUiContainer({ approvalAuthority, ports: {} }), /DraftStorePort/);

  const ui = createUiContainer({ ports: { draftStore }, approvalAuthority });
  assert.equal(ui.kind, "ui");
  assert.equal(ui.ports.approvalAuthority, approvalAuthority);
  assert.equal(ui.useCases.approveDraft.name, "ApproveDraft");
  assert.equal(ui.approveDraft, ui.useCases.approveDraft);
  assert.ok(ui.capabilities.includes("ApproveDraft"));
  assert.equal(typeof ui.approveDraft.execute, "function");
  // The UI root keeps the headless wiring for shared ports.
  assert.equal(ui.ports.draftStore, draftStore);
  assert.equal(createHeadlessContainer({ ports: { draftStore } }).useCases.approveDraft, undefined);

  // approvalAuthority is also accepted on ports for symmetry with the other ports.
  const viaPorts = createUiContainer({ ports: { draftStore, approvalAuthority } });
  assert.equal(viaPorts.ports.approvalAuthority, approvalAuthority);

  const result = await ui.approveDraft.execute({ draftId: "dr_1", revisionId: "dv_1", contentHash, actor: "local-user" });
  assert.equal(result.status, "approved");
  assert.deepEqual(granted, [{ draftId: "dr_1", revisionId: "dv_1", contentHash, actor: "local-user", force: false }]);

  await assert.rejects(
    () => ui.approveDraft.execute({ draftId: "dr_1", revisionId: "dv_old", contentHash, actor: "local-user" }),
    (error) => error.code === "DRAFT_REVISION_STALE",
  );
  await assert.rejects(
    () => ui.approveDraft.execute({ draftId: "dr_1", revisionId: "dv_1", contentHash: `sha256:${'b'.repeat(64)}`, actor: "local-user" }),
    (error) => error.code === "APPROVAL_CONTENT_MISMATCH",
  );
  await assert.rejects(
    () => ui.approveDraft.execute({ draftId: "dr_missing", revisionId: "dv_1", contentHash, actor: "local-user" }),
    (error) => error.code === "DRAFT_NOT_FOUND",
  );
  assert.equal(granted.length, 1, "failed approvals must not reach the grant port");

  // Static proof: only the UI root pulls the grant use case in.
  const uiSource = readRepo("src/composition/ui-container.js");
  assert.match(uiSource, /application\/draft\/approve-draft\.js/u);
  assert.match(uiSource, /createApproveDraftUseCase/u);
  const { analyzeDependencyGraph, findApprovalGrantChain } = await importRepo("scripts/lib/architecture-gate.js");
  const graph = analyzeDependencyGraph({ root: repoRoot });
  const adjacency = new Map();
  for (const edge of graph.edges) {
    if (!edge.to) continue;
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, new Set());
    adjacency.get(edge.from).add(edge.to);
  }
  const uiChain = findApprovalGrantChain(adjacency, "src/composition/ui-container.js");
  assert.ok(uiChain?.includes("src/application/draft/approve-draft.js"));
  assert.equal(findApprovalGrantChain(adjacency, "src/composition/headless-container.js"), null);

  // The headless closure avoids even the approval-authority port module;
  // importing individual ports keeps the grant surface out of its module graph.
  const reachableFrom = (start) => {
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length > 0) {
      for (const next of adjacency.get(queue.shift()) ?? []) {
        if (!seen.has(next)) { seen.add(next); queue.push(next); }
      }
    }
    return seen;
  };
  const headlessClosure = reachableFrom("src/composition/headless-container.js");
  assert.equal(headlessClosure.has("src/application/draft/approve-draft.js"), false);
  assert.equal(headlessClosure.has("src/domain/ports/approval-authority-port.js"), false);
  assert.equal(headlessClosure.has("src/composition/ui-container.js"), false);
  assert.ok(reachableFrom("src/composition/ui-container.js").has("src/domain/ports/approval-authority-port.js"));

  // Every layer directory exists as a physical skeleton with tracked content.
  for (const layerDirectory of ["src/domain", "src/application", "src/infrastructure", "src/adapters", "src/composition"]) {
    assert.equal(existsSync(join(repoRoot, layerDirectory)), true, layerDirectory);
    assert.match(readRepo(`${layerDirectory}/README.md`), /\S/u, `${layerDirectory}/README.md`);
  }
});
