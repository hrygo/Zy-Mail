import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { compareVersions, parseStableVersion } from "../../../../src/upgrade/policy.js";
import { isSupportedSource, latestUpgradeBaseline, readLatestCandidate } from "../scripts/candidate-acceptance.mjs";
import { requirePackagedUpgradeSource } from "../scripts/upgrade-source.mjs";
import { sourceLauncherSha256 } from "./seed-source.mjs";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
export const COLLECTOR_REL = ".agents/skills/zymail-megacube-release/scripts/candidate-acceptance.mjs";
export const FIXTURE_SERVER_REL = ".agents/skills/zymail-megacube-release/harness/fixture-server.mjs";
export const PREPARE_USER_REL = ".agents/skills/zymail-megacube-release/harness/prepare-user.mjs";
export const SEED_SOURCE_REL = ".agents/skills/zymail-megacube-release/harness/seed-source.mjs";

export function readMegacubeDevTrust(_repoRoot = REPO_ROOT, path = process.env.ZYMAIL_MEGACUBE_TRUST_ENV_FILE) {
  if (!path) {
    throw new Error("Set ZYMAIL_MEGACUBE_TRUST_ENV_FILE or pass --trust-env-file to a protected release environment file outside the repository");
  }
  const envText = readFileSync(path, "utf8");
  const keyId = /^KEY_ID=(.+)$/mu.exec(envText)?.[1]?.trim();
  const publicKey = /(-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----)/u.exec(envText)?.[1]?.trim();
  if (!keyId || !publicKey) {
    throw new Error("Unable to parse KEY_ID / PUBLIC_KEY from the trust fixture");
  }
  return { keyId, publicKey: `${publicKey}\n` };
}

export function readAcceptancePlan(values) {
  const staged = JSON.parse(readFileSync(resolve(values["staged-release"]), "utf8"));
  const { version: newVersion, minimum_source_version: minimum, before } = staged;
  const scenario = values.scenario ?? "all";
  if (staged.status !== "staged" || staged.channel !== "development" || staged.tag !== "dev" || staged.after !== before
      || !["all", "fresh", "upgrade"].includes(scenario)) {
    throw new Error("Expected a development stage receipt and --scenario all|fresh|upgrade");
  }
  parseStableVersion(newVersion);
  parseStableVersion(minimum);
  if (before !== null) parseStableVersion(before);
  const window = compareVersions(minimum, newVersion);
  if (window > 0) {
    throw new Error("The candidate does not have a supported upgrade window");
  }
  const latestBaseline = scenario !== "fresh" && values["launcher-build"] ? latestUpgradeBaseline(staged) : null;
  const supportsUpgrade = latestBaseline ? latestBaseline.version !== null : window < 0;
  if (scenario === "upgrade" && !supportsUpgrade) {
    throw new Error(latestBaseline
      ? `Latest direct upgrade unavailable (${latestBaseline.skipReason})`
      : "The candidate does not have a supported upgrade window");
  }
  const runFresh = scenario !== "upgrade";
  const runUpgrade = scenario !== "fresh" && supportsUpgrade;
  if (runUpgrade) {
    const oldVersion = values["old-version"];
    if (!values["old-dir"] || !oldVersion) throw new Error("Upgrade requires --old-dir and --old-version");
    if (!latestBaseline && !isSupportedSource(oldVersion, staged)) throw new Error("--old-version must be in the staged candidate's upgrade window");
    if (latestBaseline && oldVersion !== latestBaseline.version) {
      throw new Error(`Use the current online release ${latestBaseline.version} for --old-version`);
    }
    if (!latestBaseline && isSupportedSource(before, staged) && before !== oldVersion) {
      throw new Error(`Use the staged prior dev version ${before} for --old-version`);
    }
  }
  return { newVersion, runFresh, runUpgrade, ...(latestBaseline?.skipReason && { upgradeSkipReason: latestBaseline.skipReason }) };
}

export function resolveSourceLauncher(values, indexTag) {
  const archived = values["old-launcher"];
  const expected = values["old-launcher-sha256"];
  if (archived !== undefined || expected !== undefined) {
    if (!archived || !/^[a-f0-9]{64}$/iu.test(expected ?? "")) {
      throw new Error("Upgrade requires --old-launcher and a 64-digit --old-launcher-sha256");
    }
  }
  const sourceTag = values["old-launcher-tag"] ?? indexTag;
  if (!["latest", "dev"].includes(sourceTag) || (sourceTag !== indexTag && (indexTag !== "latest" || sourceTag !== "dev"))) {
    throw new Error("--old-launcher-tag must match the candidate tag or be dev for an archived latest upgrade source");
  }
  const path = resolve(archived ?? values.launcher);
  const sha256 = sourceLauncherSha256(path);
  if (expected && sha256 !== expected.toLowerCase()) throw new Error("Source launcher SHA-256 mismatch");
  return { path, sha256, indexTag: sourceTag };
}

export async function preflightAcceptancePlan(values) {
  const plan = readAcceptancePlan(values);
  const launcherBuild = values["launcher-build"] && resolve(values["launcher-build"]);
  const indexTag = launcherBuild ? (await readLatestCandidate(resolve(values["staged-release"]), launcherBuild)).tag : "dev";
  const sourceLauncher = plan.runUpgrade ? resolveSourceLauncher(values, indexTag) : undefined;
  if (plan.runUpgrade && indexTag === "dev") {
    const app = join(resolve(values["new-dir"]), `zymail-${plan.newVersion}.tgz`);
    await requirePackagedUpgradeSource(app, values["old-version"]);
  }
  return { ...plan, launcherBuild, indexTag, sourceLauncher };
}

export function selectSnapshotId(snapshots, selector) {
  const matches = Object.entries(snapshots).filter(([id, snapshot]) =>
    (id === selector || snapshot?.name === selector) && /^\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\}$/iu.test(id));
  if (matches.length !== 1) throw new Error(`Expected exactly one PD snapshot named or identified by ${selector}`);
  return matches[0][0];
}

export async function removeWindowsClone({ name, find, stop, remove, attempts = 16, wait = delay }) {
  const deadline = Date.now() + 45_000;
  let status = "unconfirmed";
  let lastError;
  for (let attempt = 0; attempt < attempts && Date.now() < deadline; attempt += 1) {
    try {
      const vm = find(name);
      if (!vm) return;
      status = vm.status;
      if (status === "stopped") {
        remove(name);
        if (!find(name)) return;
      } else if (status !== "stopping") {
        stop(name);
      }
    } catch (error) {
      lastError = error;
    }
    if (attempt + 1 < attempts) await wait(1000);
  }
  try {
    const vm = find(name);
    if (!vm) return;
    status = vm.status;
  } catch (error) {
    status = "unconfirmed";
    lastError = error;
  }
  throw new Error(`PD clone ${name} removal could not be verified (${status})`, { cause: lastError });
}

export function generateEphemeralTlsCert({ commonName, sanIp, outDir }) {
  const certPath = join(outDir, "fixture-ca.pem");
  const keyPath = join(outDir, "fixture-key.pem");
  const ext = `basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign,digitalSignature,keyEncipherment\nsubjectAltName=IP:${sanIp}`;
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "2", "-subj", `/CN=${commonName}`,
    "-addext", ext, "-keyout", keyPath, "-out", certPath,
  ], { stdio: ["ignore", "ignore", "pipe"] });
  return { certPath, keyPath };
}

export function createRepoSourceArchive(outPath, repoRoot = REPO_ROOT) {
  const work = mkdtempSync(join(tmpdir(), "zymail-harness-src-"));
  try {
    const base = join(work, "base.tar");
    execFileSync("git", ["archive", "--format=tar", "--prefix=source/", "-o", base, "HEAD",
      "src", "contracts", "schemas", "package.json", "scripts/lib/release-launcher-location.js"], { cwd: repoRoot });
    const sourceDir = join(work, "source");
    execFileSync("tar", ["-xf", base, "-C", work]);
    for (const relativePath of [COLLECTOR_REL, FIXTURE_SERVER_REL, PREPARE_USER_REL, SEED_SOURCE_REL]) {
      const destination = join(sourceDir, relativePath);
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(join(repoRoot, relativePath), destination);
    }
    const omitXattrs = process.platform === "darwin" ? ["--no-xattrs"] : [];
    execFileSync("tar", [...omitXattrs, "-czf", outPath, "-C", work, "source"], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
export async function startHostFixtureServer({
  host, port, certPath, keyPath, devFile, indexTag = "dev", legacyDevTag = false, versionDirs, browserDir, inputFiles = [], logPath,
}) {
  const args = [
    join(REPO_ROOT, FIXTURE_SERVER_REL),
    "--host", host,
    "--port", String(port),
    "--cert", certPath,
    "--key", keyPath,
    "--dev-file", devFile, "--index-tag", indexTag,
    ...(legacyDevTag ? ["--legacy-dev-tag"] : []),
    ...versionDirs.flatMap(([ver, dir]) => ["--version-dir", `${ver}=${dir}`]),
    ...(browserDir ? ["--browser-dir", browserDir] : []),
    ...inputFiles.flatMap(([name, path]) => ["--input-file", `${name}=${path}`]),
  ];
  const out = [];
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  let startupError;
  child.on("error", (error) => { startupError = error; });
  const closed = new Promise((resolve) => child.once("close", resolve));
  child.stdout.on("data", (chunk) => out.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => out.push(chunk.toString("utf8")));
  try {
    const deadline = Date.now() + 10_000;
    let origin;
    while (Date.now() < deadline) {
      origin = /^FIXTURE_READY (https:\/\/\S+)$/mu.exec(out.join(""))?.[1];
      if (origin) break;
      if (startupError) throw startupError;
      if (child.exitCode !== null) {
        throw new Error(`Fixture server exited early (${child.exitCode}): ${out.join("")}`);
      }
      await delay(100);
    }
    if (!origin) {
      throw new Error(`Fixture server did not become ready: ${out.join("")}`);
    }
    return {
      origin,
      async stop() {
        child.kill("SIGTERM");
        await closed;
        if (logPath) writeFileSync(logPath, out.join(""));
      },
    };
  } catch (error) {
    child.kill("SIGKILL");
    await closed;
    throw error;
  }
}
