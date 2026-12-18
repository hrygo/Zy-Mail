import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = realpathSync(mkdtempSync(join(tmpdir(), "coremail-shared-authorization-")));
process.env.ZYMAIL_HOME = join(home, "unused");
after(() => rmSync(home, { recursive: true, force: true }));
const { createSharedService } = await import("../src/managed/shared-service.js");
const { createSharedAuthorization } = await import("../src/managed/shared-authorization.js");

function caller(host, profile = "default", generation = 1) {
  return { host_installation_id: host.repeat(30), profile_id: profile, session_id: "agent-session", generation };
}

function fixture(t) {
  const dataHome = mkdtempSync(join(home, "user-"));
  const installation = { dataHome, storeId: randomUUID(), runtimeId: "a".repeat(64) };
  const service = createSharedService({ installation });
  const runtime = service.enterRuntime({ mode: "standalone" });
  runtime.ready();
  t.after(() => runtime.exit());
  let policy = "b".repeat(64);
  let mailbox = "authenticated";
  let response = Promise.resolve({ matches: [{ id: 101, subject: "Synthetic shared mailbox", sender: "Fixture", unread: true }], total: 1 });
  const authority = createSharedAuthorization({
    service, installation, instanceId: runtime.instanceId,
    currentSetupPolicy: () => "d".repeat(64), currentPolicy: () => policy,
    mailboxStatus: async () => mailbox, search: async () => response,
  });
  return {
    authority, service, installation, instanceId: runtime.instanceId,
    signOut() { mailbox = "login_required"; },
    changePolicy() { policy = "c".repeat(64); },
    delaySearch(outcome) { response = outcome; },
  };
}

async function openSetup({ service, authority }, owner, request_id = "connecting") {
  const request = { owner, request_id, kind: "setup" };
  await service.acquireService(request);
  return authority.issueSetup(request);
}

async function requestGrant({ service, authority }, owner, request_id = "activate", renew_grant) {
  const request = { owner, request_id, kind: "connection", lease_ms: 25_000, renew_grant };
  await service.acquireService(request);
  return authority.issueGrant(request);
}

test("Coremail approval is one-use, profile bound, and reuses the native mailbox across host connections", async t => {
  const f = fixture(t);
  const alice = caller("a");
  const bob = caller("b");
  await assert.rejects(requestGrant(f, alice), { code: "MANAGED_CONSENT_REQUIRED" });
  await f.service.releaseService({ owner: alice, request_id: "activate", kind: "connection" });

  for (const owner of [alice, bob]) {
    const setup = await openSetup(f, owner);
    assert.equal(f.authority.readSetup(setup.token).profile, owner.profile_id);
    f.authority.approveSetup(setup.token);
    assert.throws(() => f.authority.approveSetup(setup.token), { code: "MANAGED_SETUP_EXPIRED" });
  }
  const left = await requestGrant(f, alice, "new-activate");
  assert.deepEqual(await requestGrant(f, alice, "new-activate"), left);
  const right = await requestGrant(f, bob);
  const search = grant => f.authority.perform({ ...grant, operation: "search", query: "shared mailbox" });
  const a = await search({ grant: left.grant, owner: alice });
  const b = await search({ grant: right.grant, owner: bob });
  assert.deepEqual(a, b);
  assert.equal(a.matches[0].id, 101);
  await assert.rejects(search({ grant: left.grant, owner: { ...alice, generation: 2 } }), { code: "MANAGED_GRANT_REQUIRED" });
  await assert.rejects(search({ grant: right.grant, owner: { ...bob, profile_id: "other" } }), { code: "MANAGED_GRANT_REQUIRED" });
  const next = await requestGrant(f, alice, "renewed");
  assert.notEqual(next.grant, left.grant);
  await assert.rejects(search({ grant: left.grant, owner: alice }), { code: "MANAGED_GRANT_REQUIRED" });
  assert.equal(f.authority.revokeConnection({ owner: alice, request_id: "new-activate" }).revoked, false);
  assert.equal((await search({ grant: next.grant, owner: alice })).matches[0].id, 101);
  f.signOut();
  const status = await f.authority.perform({ grant: right.grant, owner: bob, operation: "status" });
  assert.deepEqual(status, { mailbox: "login_required" });
  await assert.rejects(search({ grant: right.grant, owner: bob }), { code: "MANAGED_LOGIN_REQUIRED" });
});

test("revocation during an in-flight result is checked again before returning it", async t => {
  const f = fixture(t);
  const owner = caller("a");
  f.authority.approveSetup((await openSetup(f, owner)).token);
  const { grant } = await requestGrant(f, owner);
  let release;
  let started;
  const entering = new Promise(resolve => { started = resolve; });
  f.delaySearch({ then(resolve) { release = resolve; started(); } });
  const action = f.authority.perform({ owner, grant, operation: "search", query: "fixture" });
  const refused = assert.rejects(action, { code: "MANAGED_GRANT_REQUIRED" });
  await entering;
  assert.equal(f.authority.revokeConnection({ owner, request_id: "activate" }).revoked, true);
  release({ matches: [], total: 0 });
  await refused;
  assert.equal(f.service.readServiceStatus().connection_holders, 0);
  assert.equal(f.service.readServiceStatus().service_mode, "standalone");
});

test("grant renewal preserves pending sign-in and a changed account policy invalidates approval", async t => {
  const f = fixture(t);
  const owner = caller("a");
  f.authority.approveSetup((await openSetup(f, owner)).token);
  const original = await requestGrant(f, owner);
  const resumed = await openSetup(f, owner, "resuming");
  assert.equal(f.authority.readSetup(resumed.token).connection_approved, true);
  const { grant } = await requestGrant(f, owner, "renewal", original.grant);
  assert.equal(f.authority.readSetup(resumed.token).connection_approved, true);
  f.changePolicy();
  assert.equal(f.authority.readSetup(resumed.token).connection_approved, false);
  await assert.rejects(f.authority.perform({ owner, grant, operation: "status" }), { code: "MANAGED_GRANT_REQUIRED" });
  await assert.rejects(requestGrant(f, owner, "next-activation"), { code: "MANAGED_CONSENT_REQUIRED" });
});

test("setupStatus auto-configures identity from complete identity_hint and surfaces partial hints", async t => {
  const dataHome = mkdtempSync(join(home, "hint-"));
  const installation = { dataHome, storeId: randomUUID(), runtimeId: "a".repeat(64) };
  const service = createSharedService({ installation });
  const runtime = service.enterRuntime({ mode: "standalone" });
  runtime.ready();
  t.after(() => runtime.exit());
  let configured = null;
  const authority = createSharedAuthorization({
    service, installation, instanceId: runtime.instanceId,
    currentSetupPolicy: () => "d".repeat(64), currentPolicy: () => "b".repeat(64),
    mailboxStatus: async () => "login_required",
    search: async () => ({ matches: [], total: 0 }),
    identityReady: () => Boolean(configured?.name && configured?.email),
    configureIdentity: (id) => { configured = { ...id }; },
  });
  const owner = caller("h");
  // Partial hint surfaces identity_hint without auto-configuring
  const partialReq = { owner, request_id: "partial-hint", kind: "setup", identity_hint: { email: "zhangsan@example.com" } };
  await service.acquireService(partialReq);
  const partialSetup = authority.issueSetup(partialReq);
  const partialStatus = await authority.setupStatus(partialSetup.token);
  assert.equal(partialStatus.identity_ready, false);
  assert.deepEqual(partialStatus.identity_hint, { email: "zhangsan@example.com" });
  assert.equal(configured, null);

  // Complete hint auto-configures identity and hides identity_hint
  const fullReq = { owner, request_id: "full-hint", kind: "setup", identity_hint: { name: " Zhang San ", email: "zhangsan@example.com" } };
  await service.acquireService(fullReq);
  const fullSetup = authority.issueSetup(fullReq);
  const fullStatus = await authority.setupStatus(fullSetup.token);
  assert.equal(fullStatus.identity_ready, true);
  assert.equal(fullStatus.identity_hint, undefined);
  assert.deepEqual(configured, { name: "Zhang San", email: "zhangsan@example.com" });
});

test("setupStatus surfaces account_conflict and connection page renders conflict guidance", async t => {
  const { coremailConnectionPage } = await import("../src/webui/routes/coremail-connection-page.js");
  const html = coremailConnectionPage("fixture-nonce");
  assert.match(html, /setup\.account_conflict/);
  assert.match(html, /#coremail-done/);

  const dataHome = mkdtempSync(join(home, "conflict-"));
  const installation = { dataHome, storeId: randomUUID(), runtimeId: "a".repeat(64) };
  const service = createSharedService({ installation });
  const runtime = service.enterRuntime({ mode: "standalone" });
  runtime.ready();
  t.after(() => runtime.exit());
  const authority = createSharedAuthorization({
    service, installation, instanceId: runtime.instanceId,
    currentSetupPolicy: () => "d".repeat(64), currentPolicy: () => "b".repeat(64),
    mailboxStatus: async () => "login_required",
    search: async () => ({ matches: [], total: 0 }),
    identityReady: () => false,
    configureIdentity: () => { throw Object.assign(new Error("conflict"), { code: "MANAGED_PROFILE_CONFLICT" }); },
  });
  const owner = caller("c");
  const req = { owner, request_id: "conflict-hint", kind: "setup", identity_hint: { name: "Zhang San", email: "wrong@example.com" } };
  await service.acquireService(req);
  const setup = authority.issueSetup(req);
  const status = await authority.setupStatus(setup.token);
  assert.equal(status.identity_ready, false);
  assert.equal(status.account_conflict, true);
  assert.deepEqual(status.identity_hint, { name: "Zhang San", email: "wrong@example.com" });
});

test("completeNativeSetup runs native login once, configures identity, and approves setup", async t => {
  const dataHome = mkdtempSync(join(home, "native-"));
  const installation = { dataHome, storeId: randomUUID(), runtimeId: "a".repeat(64) };
  const service = createSharedService({ installation });
  const runtime = service.enterRuntime({ mode: "standalone" });
  runtime.ready();
  t.after(() => runtime.exit());
  let configured = null;
  let mailbox = "login_required";
  let loginCalls = 0;
  let seenLoginOpts = null;
  const authority = createSharedAuthorization({
    service, installation, instanceId: runtime.instanceId,
    currentSetupPolicy: () => "d".repeat(64), currentPolicy: () => "b".repeat(64),
    mailboxStatus: async () => mailbox,
    search: async () => ({ matches: [], total: 0 }),
    identityReady: () => Boolean(configured?.name && configured?.email),
    configureIdentity: (id) => { configured = { ...id }; },
    startLogin: async (_signal, opts) => {
      loginCalls += 1;
      seenLoginOpts = opts;
      configured = { name: opts.identityHint?.name || "Zhang San", email: "zhangsan@example.com" };
      mailbox = "authenticated";
    },
  });
  const owner = caller("n");
  const req = { owner, request_id: "native-setup", kind: "setup", identity_hint: { name: "Zhang San", email: "zhangsan@example.com" } };
  await service.acquireService(req);
  const res = await authority.completeNativeSetup(req);
  assert.deepEqual(res, { approved: true });
  assert.equal(loginCalls, 1);
  assert.equal(seenLoginOpts.accountHint, "zhangsan@example.com");
  assert.deepEqual(configured, { name: "Zhang San", email: "zhangsan@example.com" });
  const grantReq = { owner, request_id: "native-grant", kind: "connection", lease_ms: 25_000 };
  await service.acquireService(grantReq);
  const grant = authority.issueGrant(grantReq);
  assert.equal(typeof grant.grant, "string");

  // Fails closed without approving when login leaves mailbox unauthenticated
  const failOwner = caller("f");
  mailbox = "login_required";
  configured = null;
  const failReq = { owner: failOwner, request_id: "native-fail", kind: "setup" };
  await service.acquireService(failReq);
  const failAuthority = createSharedAuthorization({
    service, installation, instanceId: runtime.instanceId,
    currentSetupPolicy: () => "d".repeat(64), currentPolicy: () => "b".repeat(64),
    mailboxStatus: async () => mailbox,
    search: async () => ({ matches: [], total: 0 }),
    identityReady: () => Boolean(configured?.name && configured?.email),
    startLogin: async () => {
      configured = { name: "Fail User", email: "fail@example.com" };
    },
  });
  await assert.rejects(failAuthority.completeNativeSetup(failReq), { code: "MANAGED_LOGIN_REQUIRED" });
  const failGrantReq = { owner: failOwner, request_id: "fail-grant", kind: "connection", lease_ms: 25_000 };
  await service.acquireService(failGrantReq);
  assert.throws(() => failAuthority.issueGrant(failGrantReq), { code: "MANAGED_CONSENT_REQUIRED" });
});

test("shared-controller WORKER_ENV forwards COREMAIL_LOCAL_DIR and shared-webui routes complete_native_setup", async t => {
  const controllerSource = readFileSync(new URL("../src/managed/shared-controller.js", import.meta.url), "utf8");
  assert.match(controllerSource, /"COREMAIL_LOCAL_DIR"/);

  const { controlSharedWebui } = await import("../src/managed/shared-webui.js");
  const dataHome = mkdtempSync(join(home, "webui-native-"));
  const installation = { dataHome, storeId: randomUUID(), runtimeId: "a".repeat(64) };
  mkdirSync(join(dataHome, ".coremail-service"), { recursive: true, mode: 0o700 });
  let configured = null;
  let mailbox = "login_required";
  const controlled = controlSharedWebui({
    installation,
    authorizationOptions: {
      currentSetupPolicy: () => "d".repeat(64),
      currentPolicy: () => "b".repeat(64),
      mailboxStatus: async () => mailbox,
      search: async () => ({ matches: [], total: 0 }),
      identityReady: () => Boolean(configured?.name && configured?.email),
      startLogin: async (_signal, opts) => {
        configured = { name: opts.identityHint?.name || "User", email: opts.accountHint || "user@example.com" };
        mailbox = "authenticated";
      },
    },
  });
  controlled.runtime.ready();
  t.after(() => {
    controlled.close();
    controlled.runtime.exit();
  });
  const service = createSharedService({ installation });
  const owner = caller("w");
  const req = { owner, request_id: "webui-native", kind: "setup", identity_hint: { name: "Wei", email: "wei@example.com" } };
  await service.acquireService(req);
  const res = await controlled.authorization.completeNativeSetup(req);
  assert.deepEqual(res, { approved: true });
  assert.deepEqual(configured, { name: "Wei", email: "wei@example.com" });
});
