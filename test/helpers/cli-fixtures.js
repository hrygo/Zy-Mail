import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createDatabase } from "../../src/db/driver.js";
import { initSchema } from "../../src/db/index.js";
import { insertEmail } from "./pipeline-fixtures.js";

const projectRoot = resolve(import.meta.dirname, "../..");

export function createCliFixture() {
  const home = mkdtempSync(join(tmpdir(), "zymail-local-cli-test-"));
  const data = join(home, "data");
  mkdirSync(data, { recursive: true });
  const db = createDatabase(join(data, "mail.db"));
  initSchema(db);
  return { home, data, db };
}

export function runNodeCli(home, args) {
  return spawnSync(process.execPath, args, {
    cwd: projectRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      ZYMAIL_TEST_NOW: "2026-08-27T10:00:00+08:00",
      ZYMAIL_HOME: home,
    },
    encoding: "utf8",
  });
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

/** Install a native launcher backed by a Node.js stub for cross-platform CLI tests. */
export function createFakeLarkCli(home, source) {
  const fakeBin = join(home, "bin");
  const stubPath = join(fakeBin, "lark-cli-stub.cjs");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(stubPath, source);

  if (process.platform === "win32") {
    const launcher = join(fakeBin, "lark-cli.cmd");
    writeFileSync(launcher, `@echo off\r\n"${process.execPath}" "${stubPath}" %*\r\n`);
    return { fakeBin, launcher, stubPath };
  }

  const launcher = join(fakeBin, "lark-cli");
  writeFileSync(launcher, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(stubPath)} "$@"\n`);
  chmodSync(launcher, 0o755);
  return { fakeBin, launcher, stubPath };
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function resetCursorToCurrentMax(db) {
  const max = db.prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM emails").get().max_id;
  db.prepare("UPDATE pipeline_cursors SET committed_index = ?").run(max);
}

export function insertInbound(db, values = {}) {
  return insertEmail(db, { ...values, direction: "inbound" });
}

export function queryCursor(home, pipeline) {
  const db = createDatabase(join(home, "data", "mail.db"));
  initSchema(db);
  const cursor = db.prepare("SELECT * FROM pipeline_cursors WHERE pipeline = ?").get(pipeline);
  db.close();
  return cursor;
}

export function cleanupFixture(fixture) {
  if (!fixture) return;
  try { fixture.db?.close(); } catch {}
  if (existsSync(fixture.home)) rmSync(fixture.home, { recursive: true, force: true });
}
