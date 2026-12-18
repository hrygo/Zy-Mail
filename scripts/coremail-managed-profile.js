#!/usr/bin/env node
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { hash } from "../src/managed/lease.js";
import { trustedPath } from "../src/managed/local-store.js";
import { checkEnterpriseProfile, PROFILE_SCHEMA, readManagedFile, readManagedJson, signingBytes } from "../src/managed/trust.js";

async function readSigningKey() {
  if (process.stdin.isTTY) throw new Error();
  const chunks = [];
  let size = 0;
  let bytes;
  try {
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > 16 * 1024) throw new Error();
    }
    bytes = Buffer.concat(chunks);
    return createPrivateKey(bytes);
  } finally {
    for (const chunk of chunks) chunk.fill(0);
    bytes?.fill(0);
  }
}

try {
  const paths = process.argv.slice(2);
  if (![4, 5].includes(paths.length) || !process.env.COREMAIL_FORGE_PROBE_URL) throw new Error();
  const [product, policyPath, ...tail] = paths.map(path => resolve(path));
  const [publicKeyPath, output] = tail.slice(-2);
  trustedPath(dirname(output), { directory: true });
  const policy = readManagedFile(policyPath);
  const enterpriseKey = createPublicKey(readManagedFile(publicKeyPath));
  const signer = await readSigningKey();
  if (signer.asymmetricKeyType !== "ed25519" || !createPublicKey(signer).equals(enterpriseKey)) throw new Error();
  const payload = {
    schema: PROFILE_SCHEMA, probe_url: process.env.COREMAIL_FORGE_PROBE_URL,
    product_profile: readManagedJson(product), policy_sha256: hash(policy),
  };
  if (tail.length === 3) payload.expected_json = readManagedJson(tail[0]);
  const envelope = { payload, signature: sign(null, signingBytes(payload), signer).toString("base64") };
  const checked = checkEnterpriseProfile(envelope, policy, { enterpriseKey });
  writeFileSync(output, JSON.stringify(envelope), { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ schema: PROFILE_SCHEMA, status: "signed", profile_sha256: checked.profile_sha256, policy_sha256: checked.policy_sha256 }));
} catch {
  console.log(JSON.stringify({ schema: PROFILE_SCHEMA, status: "failed", code: "MANAGED_PROFILE_SIGNING_FAILED" }));
  process.exitCode = 2;
}
