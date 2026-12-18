import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const CLI = join(process.cwd(), "bin", "zy-mail.js");

const SEED = `
import { join } from "node:path";
import { createDatabase } from "./src/db/driver.js";
import { initSchema } from "./src/db/index.js";
const db = createDatabase(join(process.env.ZYMAIL_HOME, "data", "mail.db"));
initSchema(db);
db.close();
`;

function home() {
  const directory = mkdtempSync(join(tmpdir(), "zymail-capabilities-cli-"));
  mkdirSync(join(directory, "data"), { recursive: true });
  return directory;
}

function run(directory, args) {
  const result = spawnSync(process.execPath, [CLI, ...args, "--agent-json"], {
    cwd: process.cwd(),
    env: { ...process.env, ZYMAIL_HOME: directory, NO_COLOR: "1" },
    encoding: "utf8",
  });
  let envelope = null;
  try {
    envelope = JSON.parse(result.stdout);
  } catch {
    envelope = null;
  }
  return { status: result.status, envelope, stderr: result.stderr };
}

test("capabilities answers before the mailbox exists and creates nothing", () => {
  const directory = home();
  try {
    const { status, envelope } = run(directory, ["capabilities"]);
    assert.equal(status, 0);
    assert.equal(envelope.status, "ready");
    assert.equal(envelope.code, "CAPABILITIES_READY");
    assert.equal(envelope.data.data_root, join(directory, "data"));
    assert.equal(envelope.data.attachments_root, join(directory, "data", "attachments"));
    assert.equal(envelope.data.mailbox_db_present, false);
    assert.equal(envelope.data.mailbox_reachable, false);
    assert.equal(envelope.data.profile, "cli");
    // The answer must not be the thing that initialises the installation.
    assert.equal(existsSync(join(directory, "data", "mail.db")), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("capabilities publishes the limits and the catalog an agent needs to plan", () => {
  const directory = home();
  try {
    const seeded = spawnSync(process.execPath, ["--input-type=module", "-e", SEED], {
      cwd: process.cwd(),
      env: { ...process.env, ZYMAIL_HOME: directory },
      encoding: "utf8",
    });
    assert.equal(seeded.status, 0, seeded.stderr);

    const { envelope } = run(directory, ["capabilities"]);
    assert.equal(envelope.data.mailbox_db_present, true);
    assert.equal(envelope.data.mailbox_reachable, true);
    assert.deepEqual(envelope.data.limits, { body_chars: 20_000, attachment_chars: 20_000 });
    assert.equal(envelope.side_effects.remote_read, false);
    assert.equal(envelope.side_effects.local_write, false);

    const byName = new Map(envelope.data.commands.map((entry) => [entry.name, entry]));
    assert.ok(byName.has("capabilities"));
    assert.ok(byName.get("attachment").subcommands.includes("text"));
    assert.ok(byName.get("query").subcommands.includes("delivery"));
    assert.deepEqual(byName.get("query").side_effect_class, ["READ_LOCAL", "READ_REMOTE", "WRITE_LOCAL"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
