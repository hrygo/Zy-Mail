import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { RELEASE_SHA256, isPositiveSafeInteger } from "../release/channel-manifest.js";

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function requireMonotonic(recorded, sequence, digest) {
  if (!isPositiveSafeInteger(recorded.sequence) || !RELEASE_SHA256.test(recorded.digest)) throw new Error();
  if (sequence < recorded.sequence) {
    throw failure("UPDATE_CHANNEL_REPLAY", "Release channel sequence is older than the accepted release");
  }
  if (sequence === recorded.sequence && digest !== recorded.digest) {
    throw failure("UPDATE_CHANNEL_COLLISION", "Release channel sequence refers to different signed bytes");
  }
}

export function acceptChannelManifest(statePath, { profile_id, trust_epoch, index_tag, sequence }, digest) {
  let db;
  try {
    if (typeof statePath !== "string" || !isAbsolute(statePath)) throw new Error();
    mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
    try { writeFileSync(statePath, "", { flag: "wx", mode: 0o600 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    if (!lstatSync(statePath).isFile()) throw new Error();
    db = new DatabaseSync(statePath);
    db.exec("PRAGMA busy_timeout = 3000; BEGIN IMMEDIATE");
    db.exec(`CREATE TABLE IF NOT EXISTS accepted_channel (
      profile_id TEXT NOT NULL,
      trust_epoch INTEGER NOT NULL,
      sequence INTEGER NOT NULL,
      digest TEXT NOT NULL,
      PRIMARY KEY (profile_id, trust_epoch)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS accepted_channel_tag (
      profile_id TEXT NOT NULL,
      trust_epoch INTEGER NOT NULL,
      index_tag TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      digest TEXT NOT NULL,
      legacy_sequence INTEGER,
      legacy_digest TEXT,
      PRIMARY KEY (profile_id, trust_epoch, index_tag)
    ) STRICT`);
    const recorded = db.prepare(
      "SELECT sequence, digest FROM accepted_channel_tag WHERE profile_id = ? AND trust_epoch = ? AND index_tag = ?",
    ).get(profile_id, trust_epoch, index_tag);
    if (recorded) requireMonotonic(recorded, sequence, digest);
    const legacy = db.prepare(
      "SELECT sequence, digest FROM accepted_channel WHERE profile_id = ? AND trust_epoch = ?",
    ).get(profile_id, trust_epoch);
    let bindLegacy = false;
    if (legacy) {
      // An untagged row remains a floor until its exact signed bytes identify the original tag.
      const bound = db.prepare(`SELECT 1 FROM accepted_channel_tag
        WHERE profile_id = ? AND trust_epoch = ? AND legacy_sequence = ? AND legacy_digest = ?`
      ).get(profile_id, trust_epoch, legacy.sequence, legacy.digest);
      if (!bound) {
        requireMonotonic(legacy, sequence, digest);
        bindLegacy = sequence === legacy.sequence;
      }
    }
    if (!recorded || sequence > recorded.sequence || bindLegacy) {
      db.prepare(`INSERT INTO accepted_channel_tag
        (profile_id, trust_epoch, index_tag, sequence, digest, legacy_sequence, legacy_digest)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (profile_id, trust_epoch, index_tag) DO UPDATE SET
          sequence = excluded.sequence, digest = excluded.digest,
          legacy_sequence = COALESCE(excluded.legacy_sequence, legacy_sequence),
          legacy_digest = COALESCE(excluded.legacy_digest, legacy_digest)`
      ).run(profile_id, trust_epoch, index_tag, sequence, digest, bindLegacy ? legacy.sequence : null, bindLegacy ? legacy.digest : null);
    }
    db.exec("COMMIT");
  } catch (error) {
    if (error.code === "UPDATE_CHANNEL_REPLAY" || error.code === "UPDATE_CHANNEL_COLLISION") throw error;
    throw failure("UPDATE_CHANNEL_STATE_FAILED", "Release channel sequence state is unavailable");
  } finally {
    // Closing rolls back any incomplete transaction and frees the writer lock.
    db?.close();
  }
}
