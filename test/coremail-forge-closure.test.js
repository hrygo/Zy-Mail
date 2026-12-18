import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const sandbox = await mkdtemp(join(tmpdir(), "coremail-forge-closure-test-"));
process.env.HOME = sandbox;
process.env.ZYMAIL_HOME = join(sandbox, ".fixture");
test.after(() => rm(sandbox, { recursive: true, force: true }));

const { default: Ajv2020 } = await import("ajv/dist/2020.js");
const { OFFLINE_POLICY_DEFAULT_FILES, verifyOfflineArchive } = await import("../src/install/offline.js");
const { auditForgeTarget, authenticateForgeClosure, signForgeClosure, verifyForgeClosure } = await import("../scripts/lib/coremail-forge-closure.js");
const { canonicalJson } = await import("../scripts/lib/coremail-forge-common.js");
const { buildForgeCompanion } = await import("../scripts/lib/coremail-forge-companion.js");
const { releaseLockDigest } = await import("../scripts/lib/coremail-forge-lock.js");
const { verifyInstalledForgeRuntime } = await import("../scripts/lib/coremail-forge-runtime.js");
const hash = (data) => createHash("sha256").update(data).digest("hex");
const json = (data) => Buffer.from(JSON.stringify(data));
const version = "1.22.3";
const revision = "aa".repeat(20);

const { buildForgeClosureFixture } = await import("./helpers/coremail-forge-closure-fixture.js");
const { inspectDistribution, inspectNative } = await import("../scripts/lib/coremail-forge-components.js");

async function fixture(target, options) {
  const root = await mkdtemp(join(sandbox, "target-"));
  return buildForgeClosureFixture(root, { target, ...options });
}

async function recordTargetReceipt({ root, spec }, changes) {
  const { file } = spec.target_receipt;
  const path = join(root, file);
  const receipt = JSON.parse(await readFile(path, "utf8"));
  const bytes = json({ ...receipt, evidence: spec.evidence, ...changes });
  await writeFile(path, bytes);
  spec.target_receipt = { file, bytes: bytes.length, sha256: hash(bytes) };
}

test("each target verifies a synthetic, complete closure with an independent public key", async () => {
  const keys = generateKeyPairSync("ed25519");
  for (const target of ["macos-arm64", "windows-x64", "linux-x64", "linux-arm64", "windows-arm64-employee-web"]) {
    const inputs = await fixture(target, {
      online: true, inline: target !== "linux-arm64",
      ...(target === "windows-arm64-employee-web" ? { executionArch: "x64" } : {}),
    });
    const receipt = await auditForgeTarget(inputs);
    assert.deepEqual(receipt.issues, [], target);
    const envelope = await signForgeClosure({ ...inputs, ...keys, allowSynthetic: true });
    const result = await verifyForgeClosure({
      ...inputs, envelope, publicKey: keys.publicKey, expectedTarget: target, allowSynthetic: true, includeRuntimeBytes: true,
    });
    assert.equal(result.status, "verified");
    assert.equal(result.track, target.endsWith("employee-web") ? "employee-web-candidate" : "priority");
    assert.equal(hash(result.offlineArchive), result.runtime.offline.sha256);
    if (target === "linux-arm64") assert.ok(result.companionEntries.has("scripts/coremail-managed.js"));
    if (target === "windows-arm64-employee-web") {
      assert.deepEqual(result.platform_receipt.execution, { node: "x64", chromium: "x64", dsh: "x64" });
    }
  }
});

test("Linux closures retain native package epochs and revision suffixes", async () => {
  const root = await mkdtemp(join(sandbox, "native-versions-"));
  const file = "native.json";
  for (const architecture of ["x64", "arm64"]) {
    const target = `linux-${architecture}`;
    const dependency = { name: "libnss3", version: "2:3.87.1-1+deb12u4", delivery: "target-system", architecture };
    async function inspect(dependencies) {
      const bytes = json({ schema: "coremail-forge-native-v1", target, dependencies });
      await writeFile(join(root, file), bytes);
      const artifact = { file, bytes: bytes.length, sha256: hash(bytes) };
      return inspectNative({ root, spec: { target, components: { native: { artifact } } } });
    }
    assert.deepEqual(await inspect([dependency, { ...dependency, name: "systemd", version: "252.39-1~deb12u2" }]), { count: 2 });
    for (const version of ["2:../lib", "2:3.87.1\nnext", `2:${"1".repeat(128)}`]) {
      await assert.rejects(inspect([{ ...dependency, version }]), { code: "NATIVE_DEPENDENCIES_INVALID" });
    }
  }
});

test("a native closure requires a nonempty native dependency inventory", async () => {
  const root = await mkdtemp(join(sandbox, "empty-native-"));
  const target = "windows-x64";
  const file = "native.json";
  const bytes = json({ schema: "coremail-forge-native-v1", target, dependencies: [] });
  await writeFile(join(root, file), bytes);
  const artifact = { file, bytes: bytes.length, sha256: hash(bytes) };
  const spec = { target, components: { native: { artifact } } };
  assert.deepEqual(await inspectNative({ root, spec: { ...spec, evidence: "synthetic" } }), { count: 0 });
  await assert.rejects(inspectNative({ root, spec: { ...spec, evidence: "native" } }), { code: "NATIVE_DEPENDENCIES_INVALID" });
});

test("macOS native signing requires the browser resource seal and a strict code-signature receipt", async () => {
  const binary = Buffer.alloc(64);
  binary.writeUInt32LE(0xfeedfacf);
  binary.writeUInt32LE(0x0100000c, 4);
  const nodePath = join(sandbox, "macos-arm64-node");
  await writeFile(nodePath, binary);
  const contents = "chromium-1234/Chromium.app/Contents";
  const browserEntries = {
    [`${contents}/MacOS/Chromium`]: binary,
    "chromium_headless_shell-1234/chrome-headless-shell": binary,
    "ffmpeg-1000/ffmpeg": binary,
  };
  const signedBrowser = "launch-and-codesign-ok";

  async function inputs(entries) {
    const candidate = await fixture("macos-arm64", { online: true, node: { path: nodePath }, browserEntries: entries });
    candidate.spec.evidence = "native";
    return candidate;
  }

  const chromiumVersion = "148.0.0.0";

  const unsealed = await inputs(browserEntries);
  await recordTargetReceipt(unsealed, { chromium: signedBrowser, chromium_version: chromiumVersion });
  const blocked = await auditForgeTarget(unsealed);
  assert.equal(blocked.status, "blocked");
  assert.deepEqual(blocked.issues.map(({ component, code }) => [component, code]),
    [["chromium", "CHROMIUM_CODE_RESOURCES_MISSING"]]);
  await assert.rejects(signForgeClosure({ ...unsealed, ...generateKeyPairSync("ed25519") }), { code: "CLOSURE_NOT_READY" });

  const sealed = await inputs({ ...browserEntries, [`${contents}/_CodeSignature/CodeResources`]: "fixture resource seal" });
  await recordTargetReceipt(sealed, { chromium: "launch-ok", chromium_version: chromiumVersion });
  const launchOnly = await auditForgeTarget(sealed);
  assert.deepEqual(launchOnly.issues.map(({ component, code }) => [component, code]),
    [["target_receipt", "TARGET_RECEIPT_MISMATCH"]]);
  await recordTargetReceipt(sealed, { chromium: signedBrowser, chromium_version: undefined });
  assert.deepEqual((await auditForgeTarget(sealed)).issues,
    [{ component: "target_receipt", code: "TARGET_RECEIPT_MISMATCH" }]);
  await recordTargetReceipt(sealed, { chromium_version: chromiumVersion });
  assert.equal((await auditForgeTarget(sealed)).status, "ready-to-sign");
});

test("a native Linux arm64 closure signs the observed Chromium version for the locked Playwright revision", async () => {
  const binary = Buffer.alloc(64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]).copy(binary);
  binary.writeUInt16LE(183, 18);
  const nodePath = join(sandbox, "linux-arm64-node");
  await writeFile(nodePath, binary);
  const declaredVersion = "148.0.7778.96";
  const observedVersion = "148.0.7778.0";
  const browserEntries = {
    "chromium-1223/chrome": binary,
    "chromium_headless_shell-1223/chrome-headless-shell": binary,
    "ffmpeg-1011/ffmpeg": binary,
  };
  const browsers = [
    { name: "chromium", revision: "1223", browserVersion: declaredVersion },
    { name: "chromium-headless-shell", revision: "1223" },
    { name: "ffmpeg", revision: "1011" },
  ];
  const inputs = await fixture("linux-arm64", {
    online: true, node: { path: nodePath }, browserEntries,
    runtimeEntries: [{ path: "node_modules/playwright-core/browsers.json", content: json({ browsers }) }],
  });
  inputs.spec.evidence = "native";
  for (const chromium_version of [declaredVersion, "148.0.7778.1", "148.0.7778.00"]) {
    await recordTargetReceipt(inputs, { chromium_version });
    assert.deepEqual((await auditForgeTarget(inputs)).issues,
      [{ component: "target_receipt", code: "TARGET_RECEIPT_MISMATCH" }]);
  }
  await recordTargetReceipt(inputs, { chromium_version: observedVersion });
  const keys = generateKeyPairSync("ed25519");
  const envelope = await signForgeClosure({ ...inputs, ...keys });
  assert.equal(envelope.payload.checked.chromium.version, declaredVersion);
  assert.equal(envelope.payload.checked.platform_receipt.chromium_version, observedVersion);
  const result = await verifyForgeClosure({ ...inputs, envelope, publicKey: keys.publicKey, expectedTarget: inputs.spec.target });
  assert.equal(result.platform_receipt.chromium_version, observedVersion);
});

test("local-test-only authorization is restricted to an explicitly allowed synthetic closure", async () => {
  const input = await fixture("macos-arm64", { online: true, distributionAuthorization: "local-test-only" });
  const keys = generateKeyPairSync("ed25519");
  const envelope = await signForgeClosure({ ...input, ...keys, allowSynthetic: true });
  const verification = { ...input, envelope, publicKey: keys.publicKey, expectedTarget: input.spec.target };
  assert.equal((await verifyForgeClosure({ ...verification, allowSynthetic: true })).evidence, "synthetic");
  await assert.rejects(verifyForgeClosure(verification), { code: "CLOSURE_SYNTHETIC_NOT_ALLOWED" });
  const relabeled = structuredClone(envelope);
  relabeled.payload.spec.evidence = "native";
  const data = Buffer.from("Coremail Forge closure v1\0" + canonicalJson(relabeled.payload));
  relabeled.signature = sign(null, data, keys.privateKey).toString("base64");
  assert.throws(() => authenticateForgeClosure({ ...verification, envelope: relabeled }),
    { code: "DISTRIBUTION_EVIDENCE_INVALID" });

  const document = JSON.parse(await readFile(join(input.root, input.spec.distribution.file), "utf8"));
  const artifacts = Object.fromEntries(document.items.map(({ role, sha256 }) => [role, sha256]));
  const distribution = await inspectDistribution({ ...input, artifacts });
  assert.ok(Object.values(distribution).every(({ authorization }) => authorization === "local-test-only"));
  await assert.rejects(inspectDistribution({ ...input, artifacts, spec: { ...input.spec, evidence: "native" } }),
    { code: "DISTRIBUTION_EVIDENCE_INVALID" });
});

test("an unsigned package cannot nominate its own trust anchor or change the signed platform", async () => {
  const inputs = await fixture();
  const trusted = generateKeyPairSync("ed25519");
  const another = generateKeyPairSync("ed25519");
  const envelope = await signForgeClosure({ ...inputs, ...trusted, allowSynthetic: true });
  const params = { ...inputs, envelope, publicKey: trusted.publicKey, expectedTarget: inputs.spec.target, allowSynthetic: true };
  await assert.rejects(verifyForgeClosure({ ...params, publicKey: another.publicKey }), { code: "CLOSURE_SIGNATURE_UNTRUSTED" });
  await assert.rejects(verifyForgeClosure({ ...params, expectedTarget: "linux-arm64" }), { code: "CLOSURE_TARGET_MISMATCH" });
  await assert.rejects(verifyForgeClosure({ ...params, allowSynthetic: false }), { code: "CLOSURE_SYNTHETIC_NOT_ALLOWED" });
  const swapped = structuredClone(envelope);
  swapped.payload.spec.target = "linux-arm64";
  await assert.rejects(verifyForgeClosure({ ...params, envelope: swapped }), { code: "CLOSURE_SIGNATURE_UNTRUSTED" });
});

test("the fixed release reports missing target pieces and rejects mismatched plugin or mutated browser bytes", async () => {
  const inputs = await fixture("linux-x64", { pluginVersion: "1.22.2" });
  await rm(join(inputs.root, inputs.spec.components.chromium.artifact.file));
  const result = await auditForgeTarget(inputs);
  assert.equal(result.status, "blocked");
  assert.ok(result.issues.some(({ component, code }) => component === "dsh_mail" && code === "DSH_MAIL_VERSION_MISMATCH"));
  assert.ok(result.issues.some(({ component }) => component === "chromium"));
  await assert.rejects(signForgeClosure({ ...inputs, ...generateKeyPairSync("ed25519"), allowSynthetic: true }), { code: "CLOSURE_NOT_READY" });
});

test("a managed closure refuses each absent production seam and every same-version market source mismatch", async () => {
  const seams = {
    "product-worker": "MANAGED_PRODUCT_WORKER_MISSING", "dsh-host": "MANAGED_DSH_HOST_MISSING",
    "dsh-client": "MANAGED_DSH_CLIENT_MISSING",
    "dsh-transport": "MANAGED_DSH_TRANSPORT_MISSING", "dsh-granted-cli": "MANAGED_DSH_GRANTED_CLI_MISSING",
  };
  for (const [missingSeam, code] of Object.entries(seams)) {
    const inputs = await fixture("linux-x64", { missingSeam, inline: missingSeam !== "dsh-granted-cli", online: true });
    const receipt = await auditForgeTarget(inputs);
    assert.equal(receipt.status, "blocked");
    assert.ok(receipt.issues.some((issue) => issue.component === "managed" && issue.code === code), JSON.stringify(receipt.issues));
  }
  const inputs = await fixture("linux-x64", { online: true, marketChanged: true });
  const receipt = await auditForgeTarget(inputs);
  assert.ok(receipt.issues.some(({ component, code }) => component === "dsh_mail" && code === "DSH_MARKET_MISMATCH"));
});

test("an inline runtime that advertises shared control must include its full signed interface", async () => {
  const partial = await fixture("linux-x64", { online: true, runtimeEntries: [{
    path: "node_modules/zymail/src/managed/shared-controller.js", content: Buffer.from("synthetic shared controller"),
  }] });
  const receipt = await auditForgeTarget(partial);
  assert.equal(receipt.status, "blocked");
  assert.ok(receipt.issues.some(({ component, code }) => component === "managed" && code === "MANAGED_SHARED_CLOSURE_INCOMPLETE"));
});

function assertInstalledVerificationDeadline(params) {
  const script = `
    import assert from "node:assert/strict";
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { join } from "node:path";
    const [options, verifier] = process.argv.slice(1);
    const input = JSON.parse(options);
    const fixture = join(await fs.realpath(input.directory), "node_modules", "zymail", "src", "managed", "product-worker.js");
    const deadline = new AbortController();
    const reason = new DOMException("Managed request deadline", "TimeoutError");
    const open = fs.open;
    fs.open = async (...args) => {
      const handle = await open(...args);
      if (args[0] === fixture) {
        const stat = handle.stat.bind(handle);
        handle.stat = async () => {
          const result = await stat();
          deadline.abort(reason);
          return result;
        };
      }
      return handle;
    };
    syncBuiltinESMExports();
    const { verifyInstalledForgeRuntime } = await import(verifier);
    await assert.rejects(verifyInstalledForgeRuntime({ ...input, signal: deadline.signal }), error => error === reason);
  `;
  const verifier = new URL("../scripts/lib/coremail-forge-runtime.js", import.meta.url);
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", script, JSON.stringify(params), verifier.href],
    { encoding: "utf8", timeout: 10_000 });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
}

test("activation can recheck installed product, dsh-mail and companion bytes against an authenticated closure", async () => {
  const defaults = Object.values(OFFLINE_POLICY_DEFAULT_FILES);
  for (const inline of [true, false]) {
    const inputs = await fixture("linux-x64", { online: true, inline,
      ...(inline && { runtimeEntries: defaults.map(path => ({ path, content: json({ fixture: true }) })) }) });
    const keys = generateKeyPairSync("ed25519");
    const envelope = await signForgeClosure({ ...inputs, ...keys, allowSynthetic: true });
    const verified = await verifyForgeClosure({
      ...inputs, envelope, publicKey: keys.publicKey, expectedTarget: inputs.spec.target,
      includeRuntimeBytes: true, allowSynthetic: true,
    });
    const directory = await mkdtemp(join(sandbox, "prepared-"));
    const decoded = verifyOfflineArchive(verified.offlineArchive, { expectedVersion: version });
    assert.equal(decoded.ok, true);
    const entries = [...decoded.entries, ...[...(verified.companionEntries ?? [])].map(([path, entry]) => ({
      path: `node_modules/zymail/${path}`, ...entry,
    }))];
    for (const { path, content, mode } of entries) {
      const output = join(directory, path);
      await mkdir(dirname(output), { recursive: true });
      await writeFile(output, content, { mode: mode & 0o111 ? 0o700 : 0o600 });
    }
    const params = {
      directory, version, runtime: verified.runtime,
      ...(inline ? {} : { companionArchivePath: join(inputs.root, inputs.spec.components.managed.artifact.file) }),
    };
    await verifyInstalledForgeRuntime(params);
    if (inline) {
      assertInstalledVerificationDeadline(params);
      await rm(join(directory, defaults[0]));
      await assert.rejects(verifyInstalledForgeRuntime({ ...params, allowStandardMode: true }),
        { code: "MANAGED_INSTALLED_RUNTIME_CHANGED" });
      await rm(join(directory, defaults[1]));
      await verifyInstalledForgeRuntime({ ...params, allowStandardMode: true });
      await assert.rejects(verifyInstalledForgeRuntime(params), { code: "MANAGED_INSTALLED_RUNTIME_CHANGED" });
      for (const path of defaults) await writeFile(join(directory, path), json({ fixture: true }), { mode: 0o600 });
    }
    const pluginSource = join(directory, "node_modules/zymail/packages/dsh-mail/src/email-routes.mjs");
    const original = await readFile(pluginSource);
    await writeFile(pluginSource, Buffer.alloc(original.length, 0x41));
    await assert.rejects(verifyInstalledForgeRuntime(params), { code: "MANAGED_INSTALLED_RUNTIME_CHANGED" });
    await writeFile(pluginSource, original);
    if (!inline) {
      const worker = join(directory, "node_modules/zymail/src/managed/product-worker.js");
      const workerBytes = await readFile(worker);
      await writeFile(worker, Buffer.alloc(workerBytes.length, 0x41));
      await assert.rejects(verifyInstalledForgeRuntime(params), { code: "MANAGED_INSTALLED_RUNTIME_CHANGED" });
    } else {
      const extra = join(directory, "node_modules/zymail/packages/dsh-mail/src/added.mjs");
      await writeFile(extra, "additional module");
      await assert.rejects(verifyInstalledForgeRuntime(params), { code: "MANAGED_INSTALLED_RUNTIME_CHANGED" });
    }
  }
});

test("online originals use the independently pinned official key before evaluating the closure key", async () => {
  const inputs = await fixture("macos-arm64", { online: true, inline: false });
  const unsigned = await auditForgeTarget({ ...inputs, officialTrust: undefined });
  assert.ok(unsigned.issues.some(({ code }) => code === "OFFICIAL_INDEX_TRUST_REQUIRED"));
  const signed = await auditForgeTarget(inputs);
  assert.deepEqual(signed.issues, []);
  assert.equal(signed.runtime.official_index.channel, "development");
  const { publicKey: wrongOfficial } = generateKeyPairSync("ed25519");
  const wrongAnchor = await auditForgeTarget({ ...inputs, officialTrust: { ...inputs.officialTrust, publicKey: wrongOfficial } });
  assert.ok(wrongAnchor.issues.some(({ code }) => code === "OFFICIAL_INDEX_UNTRUSTED"));
  const wrongChannel = await auditForgeTarget({ ...inputs, officialTrust: { ...inputs.officialTrust, channel: "production" } });
  assert.ok(wrongChannel.issues.some(({ code }) => code === "OFFICIAL_INDEX_UNTRUSTED"));
  const closure = generateKeyPairSync("ed25519");
  const envelope = await signForgeClosure({ ...inputs, ...closure, allowSynthetic: true });
  await rm(join(inputs.root, "unrelated-launcher.sh"));
  await verifyForgeClosure({
    ...inputs, envelope, publicKey: closure.publicKey, expectedTarget: inputs.spec.target, allowSynthetic: true,
  });
  await writeFile(join(inputs.root, inputs.spec.components.chromium.artifact.file), "altered Chromium");
  await assert.rejects(verifyForgeClosure({
    ...inputs, envelope, publicKey: closure.publicKey, expectedTarget: inputs.spec.target, allowSynthetic: true,
  }), { code: "CLOSURE_CONTENT_MISMATCH" });
});

test("checked lock, selections, and signed payloads conform to their published schemas", async () => {
  const { root, lock, spec, officialTrust } = await fixture("windows-x64", { online: true, distributionAuthorization: "local-test-only" });
  const closure = await signForgeClosure({
    root, lock, spec, officialTrust, ...generateKeyPairSync("ed25519"), allowSynthetic: true,
  });
  const ajv = new Ajv2020({ strictRequired: false });
  for (const [name, data] of [["lock", lock], ["target", spec], ["closure", closure]]) {
    const schema = JSON.parse(await readFile(new URL(`../contracts/coremail-forge-${name}-v1.schema.json`, import.meta.url), "utf8"));
    ajv.addSchema(schema);
    const validate = ajv.getSchema(schema.$id);
    assert.equal(validate(data), true, JSON.stringify(validate.errors));
    if (name === "closure") {
      const relabeled = structuredClone(data);
      relabeled.payload.spec.evidence = "native";
      assert.equal(validate(relabeled), false);
      for (const item of Object.values(relabeled.payload.checked.distribution)) {
        item.authorization = "enterprise-redistribution-approved";
      }
      assert.equal(validate(relabeled), false);
      relabeled.payload.checked.platform_receipt.chromium_version = "148.0.0.0";
      assert.equal(validate(relabeled), true, JSON.stringify(validate.errors));
    }
  }
  const evidence = JSON.parse(await readFile(new URL("../contracts/coremail-forge-evidence-v1.schema.json", import.meta.url), "utf8"));
  ajv.addSchema(evidence);
  const validate = ajv.getSchema(evidence.$id);
  for (const material of [spec.components.native.artifact, spec.distribution, spec.target_receipt]) {
    const document = JSON.parse(await readFile(join(root, material.file), "utf8"));
    assert.equal(validate(document), true, JSON.stringify(validate.errors));
    if (document.schema === "coremail-forge-platform-receipt-v1") {
      const macosNative = { ...document, target: "macos-arm64", evidence: "native" };
      assert.equal(validate(macosNative), false);
      macosNative.chromium = "launch-and-codesign-ok";
      assert.equal(validate(macosNative), false);
      macosNative.chromium_version = "148.0.0.0";
      assert.equal(validate(macosNative), true, JSON.stringify(validate.errors));
      assert.equal(validate({ ...document, chromium_version: "148.0.0.0" }), false);
    }
  }
});

test("the companion builder binds the exact lock, refuses overwrites, and reports missing imports", async () => {
  const inputs = await fixture("linux-arm64", { inline: false, online: true });
  const output = join(inputs.root, "new-companion.tgz");
  const packageJson = json({ name: "zymail", version });
  const companionModules = Object.fromEntries(Object.entries(inputs.managedFiles)
    .map(([path, content]) => [path, Buffer.from(content)]));
  companionModules["src/managed/controller.js"] = Buffer.from('import "../../scripts/lib/coremail-forge-common.js";');
  companionModules["scripts/lib/coremail-forge-common.js"] = Buffer.from('export const test = 1;');
  const readTree = async () => ({ files: new Map(Object.entries(companionModules)), packageJson });
  const built = await buildForgeCompanion({ ...inputs, output, sourceRevision: revision, target: inputs.spec.target, readTree });
  assert.equal(built.lock_sha256, releaseLockDigest(inputs.lock));
  const original = await readFile(output);
  assert.equal(hash(original), built.artifact.sha256);
  await assert.rejects(buildForgeCompanion({ ...inputs, output, sourceRevision: revision, target: inputs.spec.target, readTree }),
    { code: "MANAGED_COMPANION_DESTINATION_UNAVAILABLE" });
  assert.deepEqual(await readFile(output), original);
  companionModules["src/managed/controller.js"] = Buffer.from('import "../missing.js";');
  await assert.rejects(buildForgeCompanion({
    ...inputs, output: join(inputs.root, "missing.tgz"), sourceRevision: revision, target: inputs.spec.target, readTree,
  }), { code: "MANAGED_COMPANION_DEPENDENCY_MISSING" });
});

test("the CLI signs through stdin and requires an independently located verifier key", async () => {
  const { lock, spec, root } = await fixture();
  const config = await mkdtemp(join(sandbox, "configured-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const lockPath = join(config, "lock.json");
  const specPath = join(config, "target.json");
  const publicPath = join(config, "trust.pem");
  const signaturePath = join(config, "closure.json");
  await Promise.all([
    writeFile(lockPath, json(lock)),
    writeFile(specPath, json(spec)),
    writeFile(publicPath, publicKey.export({ type: "spki", format: "pem" })),
  ]);
  const script = new URL("../scripts/coremail-forge-release.js", import.meta.url);
  const cli = (args, input) => spawnSync(process.execPath, [fileURLToPath(script), ...args],
    { input, encoding: "utf8", timeout: 10_000 });
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  const signed = cli(["sign", lockPath, specPath, root, publicPath, "--allow-synthetic"], privatePem);
  assert.equal(signed.status, 0, signed.stderr);
  assert.equal(JSON.parse(signed.stdout).schema, "coremail-forge-closure-v1");
  await writeFile(signaturePath, signed.stdout);
  const verified = cli(["verify", lockPath, signaturePath, root, publicPath, spec.target, "--allow-synthetic"]);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).status, "verified");
  const bundledTrust = join(root, "candidate-key.pem");
  await writeFile(bundledTrust, publicKey.export({ type: "spki", format: "pem" }));
  const rejected = cli(["verify", lockPath, signaturePath, root, bundledTrust, spec.target, "--allow-synthetic"]);
  assert.equal(rejected.status, 1);
  assert.deepEqual(JSON.parse(rejected.stdout), {
    schema: "coremail-forge-error-v1", status: "failed", code: "TRUST_ANCHOR_INSIDE_MATERIALS",
  });
});
