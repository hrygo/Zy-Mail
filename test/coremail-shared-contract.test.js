import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import Ajv2020 from "ajv/dist/2020.js";

const root = realpathSync(mkdtempSync(join(tmpdir(), "coremail-shared-contract-")));
const dshHome = join(root, "dsh");
mkdirSync(dshHome);
Object.assign(process.env, {
  HOME: root, USERPROFILE: root, LOCALAPPDATA: join(root, "local"), APPDATA: join(root, "roaming"),
  XDG_DATA_HOME: join(root, "share"), ZYMAIL_HOME: join(root, "coremail"), DSH_HOME: dshHome,
});
after(() => rmSync(root, { recursive: true, force: true }));

const protocol = await import("../src/managed/protocol.js");
const { runManagedCli } = await import("../scripts/coremail-managed.js");

const protocolName = "coremail-managed-v2";
const active = { version: "1.22.3", install_id: "a".repeat(64) };
const candidate = { version: "1.22.3", install_id: "b".repeat(64) };
const owner = { host_installation_id: "forge-fixture", profile_id: "web", session_id: "session-1", generation: 1 };
const requestId = "request-1";
const proof = "c".repeat(64);
const ref = { protocol: protocolName, active_install: active, owner };
const activation = { ...ref, request_id: requestId, proof, lease_ms: 10_000 };
const setup = { protocol: protocolName, candidate_install: candidate, owner, request_id: requestId, proof };
const instanceId = "a1c19818-0dad-4c43-bb3b-8dccb11a9005";

function loadSchema(name) {
  return JSON.parse(readFileSync(new URL("../contracts/" + name + ".schema.json", import.meta.url), "utf8"));
}

function validator(file, definition) {
  const ajv = new Ajv2020({ strictRequired: false });
  const target = loadSchema(file);
  for (const name of ["command-result-v1", "coremail-managed-request-v1", "coremail-managed-result-v1"]) {
    ajv.addSchema(loadSchema(name));
  }
  if (file === "coremail-managed-result-v2") ajv.addSchema(loadSchema("coremail-managed-request-v2"));
  ajv.addSchema(target);
  return ajv.getSchema(target.$id + (definition ? "#/$defs/" + definition : ""));
}

function assertInput(action, input, accepted) {
  const validate = validator("coremail-managed-request-v2", action);
  assert.equal(validate(input), accepted, JSON.stringify(validate.errors));
  if (accepted) assert.equal(protocol.validateSharedRequest(action, input), input);
  else assert.throws(() => protocol.validateSharedRequest(action, input), { code: "INPUT_INVALID" });
}

test("v2_rejects_unknown_fields", () => {
  assertInput("status", { protocol: protocolName }, true);
  assertInput("activate", { ...activation, zymail_home: "/fixture" }, false);
  assertInput("begin_setup", { ...setup, owner: { ...owner, tenant: "unknown" } }, false);
  assertInput("begin_setup", { ...setup, timeout_ms: 120_000 }, true);
  assertInput("begin_setup", { ...setup, timeout_ms: 120_001 }, false);
  assertInput("status", { ...ref, timeout_ms: 10_001 }, false);
});

test("v2_requires_host_installation_id", () => {
  const legacyOwner = { profile_id: owner.profile_id, session_id: owner.session_id, generation: owner.generation };
  assertInput("activate", activation, true);
  assertInput("activate", { ...activation, owner: legacyOwner }, false);
  assertInput("activate", { ...activation, owner: { ...owner, host_installation_id: "" } }, false);
  const legacy = { protocol: "coremail-managed-v1", install: active, owner: legacyOwner };
  assert.equal(protocol.validateRequest("probe", legacy), legacy);
  assert.throws(() => protocol.validateRequest("probe", { ...ref }), { code: "MANAGED_PROTOCOL_UNSUPPORTED" });
  assert.throws(() => protocol.validateSharedRequest("probe", legacy), { code: "MANAGED_PROTOCOL_UNSUPPORTED" });
});

test("v2_binds_activation_to_active_install", () => {
  assertInput("begin_setup", setup, true);
  assertInput("probe", { protocol: protocolName, owner, candidate_install: candidate }, true);
  assertInput("probe", ref, true);
  assertInput("probe", { ...ref, candidate_install: candidate }, false);
  assertInput("activate", { ...setup, lease_ms: 10_000 }, false);
  assertInput("activate", { ...activation, candidate_install: candidate }, false);
  const activationRelease = { ...ref, activation_request_id: requestId };
  const setupRelease = { protocol: protocolName, owner, candidate_install: candidate, setup_request_id: requestId };
  assertInput("deactivate", setupRelease, true);
  assertInput("deactivate", activationRelease, true);
  assertInput("deactivate", { ...activationRelease, disconnect: true }, true);
  assertInput("deactivate", { ...activationRelease, disconnect: false }, false);
  assertInput("deactivate", { ...setupRelease, disconnect: true }, false);
  assertInput("deactivate", { ...setupRelease, activation_request_id: requestId }, false);
  assertInput("deactivate", { ...setupRelease, setup_request_id: undefined, activation_request_id: requestId }, false);
  assertInput("status", activationRelease, true);
  assertInput("status", setupRelease, true);
  assertInput("status", { protocol: protocolName, activation_request_id: requestId }, false);
});

test("v2_distinguishes_release_outcomes", () => {
  const validate = validator("coremail-managed-result-v2", "deactivate");
  const base = { protocol: protocolName, action: "deactivate", state: "released", revoked: true };
  const lastExit = { instance_id: instanceId, stopped_at: 1 };
  for (const stop_state of ["not_owned", "still_in_use", "stopping"]) {
    assert.equal(validate({ ...base, stop_state }), true, JSON.stringify(validate.errors));
    assert.equal(validate({ ...base, stop_state, last_exit: lastExit }), false);
  }
  assert.equal(validate({ ...base, stop_state: "stopped", last_exit: lastExit }), true, JSON.stringify(validate.errors));
  assert.equal(validate({ ...base, stop_state: "stopped" }), false);
});

test("v2_upgrade_binds_a_prepared_candidate_and_the_active_installation", () => {
  const request = { ...ref, candidate_install: candidate, proof };
  assertInput("upgrade", request, true);
  assertInput("upgrade", { ...request, timeout_ms: 900_000 }, true);
  assertInput("upgrade", { ...request, timeout_ms: 900_001 }, false);
  assertInput("upgrade", { ...request, active_install: undefined }, false);
  assertInput("upgrade", { ...request, candidate_install: undefined }, false);
  assertInput("upgrade", { ...request, grant: proof }, false);
  const validate = validator("coremail-managed-result-v2", "upgrade");
  const result = { protocol: protocolName, action: "upgrade", state: "upgraded", service_mode: "on_demand",
    active_install: candidate, store_id: instanceId, job_id: "up_" + instanceId, reused: false };
  assert.equal(validate(result), true, JSON.stringify(validate.errors));
  assert.equal(validate({ ...result, grant: proof }), false);
});

test("v2_public_status_and_setup_exclude_mailbox_grants", () => {
  const status = validator("coremail-managed-result-v2", "status");
  const waiting = { protocol: protocolName, action: "status", state: "consent_required" };
  assert.equal(status(waiting), true, JSON.stringify(status.errors));
  assert.equal(status({ ...waiting, data_home: "/fixture" }), false);
  assert.equal(status({ ...waiting, grant: proof }), false);
  const begin = validator("coremail-managed-result-v2", "begin_setup");
  const pending = { protocol: protocolName, action: "begin_setup", state: "setup_required", active_install: active,
    setup_request_id: requestId, setup_url: "http://127.0.0.1:12345/coremail/connect", expires_at: 10_000 };
  assert.equal(begin(pending), true, JSON.stringify(begin.errors));
  assert.equal(begin({ ...pending, grant: proof }), false);
});

test("the CLI validates v2 before touching a service", async () => {
  async function cli(action, request) {
    return runManagedCli([action, "--stdin-json", "--agent-json"], {
      env: { DSH_HOME: dshHome },
      stdin: Readable.from([Buffer.from(JSON.stringify(request))]),
    });
  }
  const invalid = await cli("begin-setup", { ...setup, grant: proof });
  assert.equal(invalid.exitCode, 2);
  assert.equal(invalid.result.code, "INPUT_INVALID");
  assert.equal(invalid.result.command, "managed begin-setup");
  assert.deepEqual(invalid.result.data, { protocol: protocolName, action: "begin_setup" });
  const v2Envelope = validator("coremail-managed-result-v2", "envelope");
  assert.equal(v2Envelope(invalid.result), true, JSON.stringify(v2Envelope.errors));
  const missing = await cli("status", { protocol: protocolName });
  assert.equal(missing.result.data.state, "missing");
  assert.equal(v2Envelope(missing.result), true, JSON.stringify(v2Envelope.errors));
  const v1Status = await cli("status", { protocol: "coremail-managed-v1" });
  assert.equal(v1Status.result.data.state, "install_reference_required");
  const unsupported = await cli("status", { protocol: "coremail-managed-v99" });
  assert.equal(unsupported.result.code, "MANAGED_PROTOCOL_UNSUPPORTED");
  assert.deepEqual(readdirSync(dshHome), []);
});

test("v2_accepts_bounded_identity_hint_on_begin_setup_only", () => {
  assertInput("begin_setup", { ...setup, identity_hint: { name: "Zhang San", email: "zhangsan@example.com" } }, true);
  assertInput("begin_setup", { ...setup, identity_hint: { email: "zhangsan@example.com" } }, true);
  assertInput("begin_setup", { ...setup, identity_hint: { name: "Zhang San" } }, true);
  assertInput("begin_setup", { ...setup, identity_hint: {} }, false);
  assertInput("begin_setup", { ...setup, identity_hint: { name: "   " } }, false);
  assertInput("begin_setup", { ...setup, identity_hint: { email: "not-an-email" } }, false);
  assertInput("begin_setup", { ...setup, identity_hint: { name: "a\nb" } }, false);
  assertInput("begin_setup", { ...setup, identity_hint: { name: "Zhang San", extra: "x" } }, false);
  assertInput("activate", { ...activation, identity_hint: { name: "Zhang San" } }, false);
});

test("v2_supports_native_mode_on_begin_setup_and_connected_result", () => {
  assertInput("begin_setup", { ...setup, mode: "web" }, true);
  assertInput("begin_setup", { ...setup, mode: "native" }, true);
  assertInput("begin_setup", { ...setup, mode: "native", timeout_ms: 300_000 }, true);
  assertInput("begin_setup", { ...setup, mode: "native", timeout_ms: 300_001 }, false);
  assertInput("begin_setup", { ...setup, mode: "web", timeout_ms: 120_001 }, false);
  assertInput("begin_setup", { ...setup, mode: "invalid" }, false);
  assertInput("activate", { ...activation, mode: "native" }, false);

  const begin = validator("coremail-managed-result-v2", "begin_setup");
  const connected = {
    protocol: protocolName,
    action: "begin_setup",
    state: "connected",
    active_install: active,
    setup_request_id: requestId,
  };
  assert.equal(begin(connected), true, JSON.stringify(begin.errors));
  assert.equal(begin({ ...connected, grant: proof }), false);
  assert.equal(begin({ ...connected, setup_url: "http://127.0.0.1:12345/coremail/connect" }), false);
});
