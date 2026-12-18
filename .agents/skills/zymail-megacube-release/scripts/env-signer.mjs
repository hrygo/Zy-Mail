#!/usr/bin/env node
import { createPrivateKey, sign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const envPath = process.env.ZYMAIL_MEGACUBE_ENV_FILE || join(homedir(), ".config", "zymail", "megacube-release.env");

function readEnvValue(fileContent, key) {
  for (const rawLine of fileContent.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    if (k !== key) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    return val;
  }
  return undefined;
}

const seedB64 = process.env.ZYMAIL_MEGACUBE_SIGNING_SEED_B64
  || (existsSync(envPath) ? readEnvValue(readFileSync(envPath, "utf8"), "ZYMAIL_MEGACUBE_SIGNING_SEED_B64") : undefined);
if (!seedB64) {
  console.error(`Missing ZYMAIL_MEGACUBE_SIGNING_SEED_B64 in environment or ${envPath}`);
  process.exit(1);
}
const seed = Buffer.from(seedB64, "base64");
if (seed.length !== 32) {
  console.error("Invalid Ed25519 seed length (expected 32 bytes)");
  process.exit(1);
}

const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
const key = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, seed]), format: "der", type: "pkcs8" });

if (process.argv.includes("--self-test")) {
  const probe = Buffer.from("selftest");
  const sig = sign(null, probe, key);
  if (sig.length !== 64) process.exit(2);
  console.log(`OK sig_bytes=${sig.length} source=${envPath}`);
  process.exit(0);
}

const payload = readFileSync(0);
const signature = sign(null, payload, key);
process.stdout.write(signature);
