import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";

import { loadRecipientPolicy } from "../../../../src/policy/recipient-policy.js";
import { defaultProductProfileDocument, validateProductProfileDocument } from "../../../../src/product-profile.js";

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

const { values } = parseArgs({ options: {
  origin: { type: "string" }, port: { type: "string" }, "seed-policy": { type: "boolean" },
  deployed: { type: "boolean" }, "read-deployed-port": { type: "boolean" },
} });
const home = process.env.ZYMAIL_HOME;
if (!home || !isAbsolute(home)) throw new Error("Expected an isolated ZYMAIL_HOME");
const configPath = join(home, "config.toml");

async function readDeployedSetup() {
  const { usesBrowserAuth } = await import("../../../../src/auth/mode.js");
  const { parseToml } = await import("../../../../src/config.js");
  const config = parseToml(readFileSync(configPath, "utf8"));
  if (!usesBrowserAuth(join(home, "data")) || config.user?.name || config.user?.email) {
    throw new Error("Expected a deployed fixture that still needs its first user identity");
  }
  return config;
}

if (values["read-deployed-port"]) {
  if (Object.keys(values).length !== 1) throw new Error("--read-deployed-port is a read-only mode");
  const config = await readDeployedSetup();
  const port = config.webui?.port ?? 12345;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid deployed WebUI port");
  process.stdout.write(String(port));
  process.exit(0);
}

const fixture = URL.parse(values.origin ?? "");
const port = Number(values.port);
if (!fixture || fixture.protocol !== "https:" || fixture.origin !== values.origin
    || !isIPv4(fixture.hostname) || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("Expected an isolated ZYMAIL_HOME, HTTPS fixture --origin, and WebUI --port");
}

const policyRoot = join(home, "policies");
const profilePath = join(policyRoot, "product-profile.json");
const policyPath = join(policyRoot, "recipient-policy.json");
const pointerPath = join(policyRoot, "current.json");
const hasProfile = existsSync(profilePath);
const hasPolicy = existsSync(policyPath);
const deployed = values.deployed === true;
if (existsSync(configPath) !== deployed || (deployed && values["seed-policy"])) {
  throw new Error("Expected a fresh fixture home or a deployed browser setup handoff");
}
if (deployed) await readDeployedSetup();
if (!values["seed-policy"] && (!hasProfile || !hasPolicy)) throw new Error("First-run policy documents are missing");
if (hasPolicy) {
  const policy = loadRecipientPolicy({ policyPath, required: true });
  if (policy.recipients.size || policy.expires_at) throw new Error("Expected the empty acceptance policy");
}

const profile = validateProductProfileDocument({
  ...(hasProfile ? JSON.parse(readFileSync(profilePath, "utf8")) : defaultProductProfileDocument()),
  webmail_url: fixture.origin,
  coremail_api_base: `${fixture.origin}/coremail`,
});
const sessionFile = join(home, "data", "api-session.json");
const credentialFile = join(home, "data", "synthetic-credential");
const config = `[user]
name = "Isolated Candidate QA"
email = "candidate@example.invalid"

[credentials]
method = "file"
path = ${JSON.stringify(credentialFile)}

[webui]
port = ${port}
open_browser = false
background_sync = false

[automation]
enabled = false
`;

mkdirSync(policyRoot, { recursive: true, mode: 0o700 });
mkdirSync(join(home, "data"), { recursive: true, mode: 0o700 });
const profileBytes = json(profile);
// First-run evidence has already been saved. Keep the fixture profile bound to the unsigned default policy.
if (hasPolicy && existsSync(pointerPath)) {
  const pointer = JSON.parse(readFileSync(pointerPath, "utf8"));
  const packageDir = join(policyRoot, pointer.package_path);
  const manifestPath = join(packageDir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.signature) throw new Error("Expected an unsigned acceptance policy");
  const entry = manifest.files.find(({ path }) => path === "product-profile.json");
  if (entry) {
    entry.sha256 = sha256(profileBytes);
    const manifestBytes = json(manifest);
    writeFileSync(join(packageDir, "product-profile.json"), profileBytes, { mode: 0o600 });
    writeFileSync(manifestPath, manifestBytes, { mode: 0o600 });
    writeFileSync(pointerPath, json({ ...pointer, package_sha256: sha256(manifestBytes) }), { mode: 0o600 });
  }
}
writeFileSync(profilePath, profileBytes, { mode: 0o600 });
if (!hasPolicy) {
  writeFileSync(policyPath, JSON.stringify({
    kind: "zymail-recipient-policy", schema_version: 1, policy_version: "0.0.0", protected_recipients: [],
  }), { flag: "wx", mode: 0o600 });
}
loadRecipientPolicy({ policyPath, required: true });
if (deployed) {
  const { configureFromObject } = await import("../../../../src/setup/config-writer.js");
  configureFromObject({ name: "Isolated Candidate QA", email: "candidate@example.invalid", automation_enabled: false });
} else {
  writeFileSync(configPath, config, { flag: "wx", mode: 0o600 });
  writeFileSync(credentialFile, "Synthetic acceptance credential.\n", { flag: "wx", mode: 0o600 });
}
writeFileSync(sessionFile, JSON.stringify({
  sid: "isolated-qa-sid", cookieString: "isolated-qa=1", savedAt: new Date().toISOString(),
}), { flag: "wx", mode: 0o600 });
