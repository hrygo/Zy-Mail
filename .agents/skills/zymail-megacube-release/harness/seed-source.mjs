import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { resolveSystemPowerShell } from "../../../../src/update/config.js";
import { parseStableVersion } from "../../../../src/upgrade/policy.js";

const launcherLimit = 8 * 1024 * 1024;
const digestPattern = /^[a-f0-9]{64}$/u;
const diagnosticCode = /^(?:UPDATE|UPGRADE)_[A-Z0-9_]{1,64}$/u;
const buildIdPattern = /^sha256:[a-f0-9]{32}$/u;
const syntheticMail = ["zymail-acceptance@example.invalid", "Migration acceptance fixture", "Synthetic mailbox record"];

export function sourceLauncherSha256(path) {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.size < 1n || before.size > BigInt(launcherLimit)) {
    throw new Error("Invalid source launcher file");
  }
  const bytes = readFileSync(path);
  const after = lstatSync(path, { bigint: true });
  if (BigInt(bytes.length) !== before.size || !after.isFile() || before.ino !== after.ino || before.dev !== after.dev
    || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new Error("Source launcher changed while reading");
  }
  return createHash("sha256").update(bytes).digest("hex");
}

export async function readWebUiHealth(port, version, { attempts = 5, retryMs = 500, wait = delay } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid WebUI port");
  if (!Number.isInteger(attempts) || attempts < 1) throw new Error("Invalid health check attempts");
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
  const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
    redirect: "error", signal: AbortSignal.timeout(5000),
  });
      if (!response.ok) {
        await response.body?.cancel();
        lastError = new Error(`WebUI health check returned HTTP ${response.status}`);
      } else {
        const health = await response.json();
        if (health?.status === "ok" && health.version === version) {
          return { status: "ok", version, port };
        }
        lastError = new Error(`WebUI health mismatch (status=${health?.status ?? "unknown"}, version=${health?.version ?? "unknown"})`);
      }
    } catch (error) {
      lastError = error;
    }
    if (attempt + 1 < attempts) await wait(retryMs);
  }
  throw new Error(`WebUI did not reach healthy version ${version}`, { cause: lastError });
}

export async function probeMigrationFixture(home, seed = false) {
  if (!home || !isAbsolute(home)
    || !/^email = "candidate@example\.invalid"\r?$/mu.test(readFileSync(join(home, "config.toml"), "utf8"))) {
    throw new Error("Migration verification requires the isolated synthetic user");
  }
  const path = join(home, "data", "mail.db");
  if (!lstatSync(path).isFile()) throw new Error("The isolated source has no mailbox database");
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(path, { readOnly: !seed });
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    if (seed) database.prepare("INSERT INTO emails (message_id, subject, text_body) VALUES (?, ?, ?) ON CONFLICT(message_id) DO NOTHING").run(...syntheticMail);
    const row = database.prepare("SELECT message_id, subject, text_body FROM emails WHERE message_id = ?").get(syntheticMail[0]);
    const fields = row && [row.message_id, row.subject, row.text_body];
    if (!fields || fields.some((value, index) => value !== syntheticMail[index])
      || database.prepare("PRAGMA quick_check").get().quick_check !== "ok") {
      throw new Error("The synthetic mailbox record or database failed verification");
    }
    return {
      sha256: createHash("sha256").update(JSON.stringify(fields)).digest("hex"),
      schema_epoch: database.prepare("PRAGMA user_version").get().user_version,
    };
  } finally {
    database.close();
  }
}

async function installSource({ launcher, sha256, version, port, "seed-migration": seed }) {
  parseStableVersion(version);
  const webUiPort = Number(port);
  if (!launcher || !isAbsolute(launcher) || !digestPattern.test(sha256 ?? "")
    || !Number.isInteger(webUiPort) || webUiPort < 1 || webUiPort > 65535) {
    throw new Error("Expected an absolute source launcher path, SHA-256, version and WebUI port");
  }
  if (sourceLauncherSha256(launcher) !== sha256) throw new Error("Source launcher SHA-256 mismatch");
  const windows = process.platform === "win32";
  const executable = windows ? resolveSystemPowerShell() : "/bin/sh";
  const args = windows
    ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", launcher, "-Json"] : [launcher, "--json"];
  const child = spawnSync(executable, args, {
    stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 30 * 60_000, maxBuffer: 64 * 1024, windowsHide: true,
  });
  if (sourceLauncherSha256(launcher) !== sha256) throw new Error("Source launcher changed during installation");

  let receipt;
  try { receipt = JSON.parse(child.stdout); } catch {}
  const { data } = receipt ?? {};
  if (child.status !== 0 || child.error || child.signal || receipt?.schema_version !== 1 || receipt.exit_code !== 0
    || receipt.status !== "ready" || receipt.code !== "UPDATE_INSTALL_READY" || data?.phase !== "ready"
    || data.completion !== "ready" || data.target_version !== version) {
    const codes = [data?.error_code, receipt?.code].filter((code) => diagnosticCode.test(code ?? ""));
    throw new Error(`Source installation did not reach ready (exit=${child.status ?? "unknown"}${codes.length ? `, ${codes.join(", ")}` : ""})`);
  }

  const health = await readWebUiHealth(webUiPort, version);
  return {
    schema_version: 1, status: "ready", code: "UPDATE_INSTALL_READY", exit_code: 0,
    data: {
      phase: "ready", completion: "ready", target_version: version,
      ...(buildIdPattern.test(data.build_id ?? "") && { build_id: data.build_id }),
      ...(digestPattern.test(data.application_sha256 ?? "") && { application_sha256: data.application_sha256 }),
      ...(["npm", "offline"].includes(data.install_method) && { install_method: data.install_method }),
    },
    launcher_sha256: sha256, health,
    ...(seed && { migration_fixture: await probeMigrationFixture(process.env.ZYMAIL_HOME, true) }),
  };
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? "")) {
  try {
    const { values } = parseArgs({ options: {
      launcher: { type: "string" }, sha256: { type: "string" }, version: { type: "string" }, port: { type: "string" },
      "seed-migration": { type: "boolean" },
    } });
    process.stdout.write(`${JSON.stringify(await installSource(values))}\n`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
