#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";

import { readLauncherBuildFacts } from "../../../../scripts/lib/release-launcher-location.js";
import { stageReleaseLaunchers, verifyReleaseLaunchers } from "./launchers.mjs";

const publicOrigin = String(process.env.ZYMAIL_MEGACUBE_REGISTRY_ORIGIN || "").replace(/\/+$/u, "");
const channel = "development";
const absolutePaths = ["build-receipt", "launcher-directory", "readback-directory", "ca-file"];

function submitLaunchers(sshHost, revision, bodies) {
  const result = spawnSync("ssh", ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8",
    sshHost, "/usr/local/sbin/zymail-launcher-publisher"], {
    input: JSON.stringify({ schema_version: 1, revision, launchers: bodies }),
    encoding: "utf8", maxBuffer: 32 * 1024, timeout: 45_000,
  });
  let reply;
  try { reply = JSON.parse(result.stdout); }
  catch { throw new Error("MEGACUBE_LAUNCHER_PUBLISHER_UNAVAILABLE"); }
  if (result.status !== 0 || reply?.schema_version !== 1 || reply.revision !== revision
      || !["published", "already_present"].includes(reply.status)) {
    const code = /^[A-Z][A-Z0-9_]{0,75}$/u.test(reply?.code ?? "") ? reply.code : "INVALID_RESULT";
    throw new Error(`MEGACUBE_LAUNCHER_PUBLISHER_${code}`);
  }
  return reply.status;
}

async function existingDirectory(path) {
  const existing = await lstat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing && !existing.isDirectory()) throw new Error("MEGACUBE_LAUNCHER_READBACK_DIRECTORY_INVALID");
  return Boolean(existing);
}

async function main() {
  const { values } = parseArgs({ options: {
    "build-receipt": { type: "string" },
    "launcher-directory": { type: "string" },
    "readback-directory": { type: "string" },
    "ca-file": { type: "string" },
    "ssh-host": { type: "string" },
  } });
  if (absolutePaths.some((name) => !isAbsolute(values[name] ?? ""))
      || !/^[a-z0-9][a-z0-9.-]*$/iu.test(values["ssh-host"] ?? "")
      || !/^https:\/\/[^/]+$/u.test(publicOrigin)) {
    throw new Error("MEGACUBE_LAUNCHER_DEPLOY_INPUT_INVALID");
  }
  const build = JSON.parse(await readFile(values["build-receipt"], "utf8"));
  if (!["dev", "latest"].includes(build?.index_tag)) throw new Error("DELIVERY_LAUNCHER_BUILD_MISMATCH");
  const { revision, artifacts } = readLauncherBuildFacts(build, { channel, indexTag: build.index_tag });
  const ca = await readFile(values["ca-file"]);
  const originals = values["launcher-directory"];
  const readbackDirectory = values["readback-directory"];
  const launchers = await stageReleaseLaunchers(originals);
  const bodies = await Promise.all(launchers.map(async ({ name, bytes, sha256 }, index) => {
    const expected = artifacts[index];
    const body = await readFile(join(originals, name));
    if (expected.name !== name || expected.bytes !== bytes || expected.sha256 !== sha256
        || body.length !== bytes || createHash("sha256").update(body).digest("hex") !== sha256) {
      throw new Error("DELIVERY_LAUNCHER_BUILD_MISMATCH");
    }
    return body.toString("base64");
  }));
  const haveReadback = await existingDirectory(readbackDirectory);
  if (haveReadback) await verifyReleaseLaunchers({ launchers, readbackDirectory });
  const pending = haveReadback ? null : await mkdtemp(join(dirname(readbackDirectory), ".launcher-readback-"));
  try {
    const publication = submitLaunchers(values["ssh-host"], revision, bodies);
    const publicBase = `${publicOrigin}/zymail-install/${channel}/${revision}`;
    const receipt = await verifyReleaseLaunchers({ launchers, publicBase, ca,
      ...(pending && { savePublicReadback: (name, bytes) => writeFile(join(pending, name), bytes, { flag: "wx", mode: 0o600 }) }),
    });
    if (pending) {
      if (await existingDirectory(readbackDirectory)) throw new Error("MEGACUBE_LAUNCHER_READBACK_DIRECTORY_CHANGED");
      await rename(pending, readbackDirectory);
    }
    return { status: "verified", publication, index_tag: build.index_tag, launchers: receipt };
  } finally {
    if (pending) await rm(pending, { recursive: true, force: true });
  }
}

try {
  process.stdout.write(`${JSON.stringify(await main())}\n`);
} catch (error) {
  const code = /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.code ?? error.message)
    ? (error.code ?? error.message) : "MEGACUBE_LAUNCHER_DEPLOY_FAILED";
  process.stdout.write(`${JSON.stringify({ status: "failed", code, ...(error.launcher && { launcher: error.launcher }) })}\n`);
  process.exitCode = 1;
}
