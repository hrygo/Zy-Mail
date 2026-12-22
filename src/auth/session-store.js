import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { paths } from "../paths.js";
import { getRuntimeHandshake } from "./runtime-handshake.js";

const SESSION_FILE = paths.session;
const ENVELOPE_VERSION = 1;
const ENVELOPE_ALG = "aes-256-gcm";

// Pure-memory session fallback used when RuntimeStdinHandshake sets sessionKey === null
// (e.g. Linux without libsecret). Never writes plaintext sid/cookies to disk.
const memorySessions = new Map();

function isUsableSession(session) {
  return Boolean(session
    && typeof session.sid === "string" && session.sid
    && typeof session.cookieString === "string" && session.cookieString);
}

function sessionFreshness(session) {
  const parsed = Date.parse(session?.savedAt ?? "");
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The managed encrypted file and the CLI plaintext file are two writers of the
 * same session: the desktop shell/its child jobs use the managed store, while
 * an external `zy-mail login`/`webui-sync` process writes the plaintext store.
 * Prefer whichever copy carries the newer `savedAt` so neither side can pin a
 * stale session after the other one refreshed it.
 */
function pickNewerSession(primary, fallback) {
  if (!isUsableSession(primary)) return isUsableSession(fallback) ? fallback : null;
  if (!isUsableSession(fallback)) return primary;
  const primaryAt = sessionFreshness(primary);
  const fallbackAt = sessionFreshness(fallback);
  if (primaryAt !== null && fallbackAt !== null && fallbackAt > primaryAt) return fallback;
  return primary;
}

export function resolveSessionFilePath({ shellId = getRuntimeHandshake()?.shellId, baseSessionPath = SESSION_FILE } = {}) {
  if (typeof shellId === "string" && shellId.trim()) {
    return join(dirname(baseSessionPath), `api-session.${shellId.trim()}.json`);
  }
  return baseSessionPath;
}

function resolveKeyBuffer(sessionKey) {
  if (sessionKey === null || sessionKey === undefined) return null;
  if (Buffer.isBuffer(sessionKey)) {
    if (sessionKey.length !== 32) throw new TypeError("sessionKey buffer must be 32 bytes");
    return sessionKey;
  }
  if (typeof sessionKey === "string") {
    const decoded = Buffer.from(sessionKey, "base64");
    if (decoded.length !== 32) throw new TypeError("sessionKey must decode to 32 bytes");
    return decoded;
  }
  throw new TypeError("Invalid sessionKey type");
}

function resolveStorageMode(options = {}) {
  const handshake = getRuntimeHandshake();
  const hasExplicitKey = Object.prototype.hasOwnProperty.call(options, "sessionKey") && options.sessionKey !== undefined;
  const hasExplicitShell = Object.prototype.hasOwnProperty.call(options, "shellId");
  const shellId = hasExplicitShell ? options.shellId : handshake?.shellId ?? null;
  const sessionFile = options.sessionFile ?? resolveSessionFilePath({ shellId });
  // Only the default on-disk layout has a CLI plaintext mirror beside the
  // managed ciphertext. Tests and callers that inject an explicit sessionFile
  // stay isolated to that file.
  const mirrorFile = options.sessionFile === undefined && sessionFile !== SESSION_FILE ? SESSION_FILE : null;

  if (hasExplicitKey) {
    const keyBuf = resolveKeyBuffer(options.sessionKey);
    return {
      managed: true,
      memoryOnly: keyBuf === null,
      keyBuf,
      shellId: shellId || "default",
      sessionFile,
      mirrorFile,
    };
  }

  if (handshake) {
    return {
      managed: true,
      memoryOnly: handshake.sessionKeyBuffer === null,
      keyBuf: handshake.sessionKeyBuffer,
      shellId: handshake.shellId,
      sessionFile,
      mirrorFile,
    };
  }

  return {
    managed: false,
    memoryOnly: false,
    keyBuf: null,
    shellId: null,
    sessionFile,
    mirrorFile: null,
  };
}

export function encryptSessionPayload(payload, keyBuf) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ENVELOPE_ALG, keyBuf, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: ENVELOPE_VERSION,
    alg: ENVELOPE_ALG,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

export function decryptSessionPayload(envelope, keyBuf) {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return null;
  if (envelope.version !== ENVELOPE_VERSION || envelope.alg !== ENVELOPE_ALG) return null;
  if (typeof envelope.iv !== "string" || typeof envelope.tag !== "string" || typeof envelope.ciphertext !== "string") {
    return null;
  }
  try {
    const iv = Buffer.from(envelope.iv, "base64");
    const tag = Buffer.from(envelope.tag, "base64");
    const ciphertext = Buffer.from(envelope.ciphertext, "base64");
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = createDecipheriv(ENVELOPE_ALG, keyBuf, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(decrypted);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeSessionRecord(session) {
  return {
    sid: session.sid,
    cookieString: session.cookieString,
    auth: session.auth || null,
    ...(typeof session.verified_account === "string" && { verified_account: session.verified_account }),
    savedAt: new Date().toISOString(),
  };
}

function readSessionFile(path, mode) {
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    if (mode.managed && mode.keyBuf) {
      return decryptSessionPayload(raw, mode.keyBuf);
    }
    if (raw && typeof raw === "object" && raw.alg === ENVELOPE_ALG && raw.ciphertext) {
      // Encrypted envelope without a key cannot be decrypted.
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

function removeSessionFile(path) {
  try { unlinkSync(path); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
}

export function loadSession(options = {}) {
  const mode = resolveStorageMode(options);
  if (mode.memoryOnly) {
    // Never read or delete undecryptable disk ciphertext in memory-only mode.
    // The CLI plaintext session is a separate, already-existing contract: when
    // the managed key is unavailable, fall back to it read-only so a valid
    // session is still honoured instead of being reported as missing.
    const remembered = memorySessions.get(mode.shellId);
    if (remembered) return remembered;
    if (mode.mirrorFile) {
      const mirrored = readSessionFile(mode.mirrorFile, { managed: false, keyBuf: null });
      if (isUsableSession(mirrored)) return mirrored;
    }
    return null;
  }
  if (mode.managed && mode.mirrorFile) {
    const managed = readSessionFile(mode.sessionFile, mode);
    const mirrored = readSessionFile(mode.mirrorFile, { managed: false, keyBuf: null });
    return pickNewerSession(managed, mirrored);
  }
  return readSessionFile(mode.sessionFile, mode);
}

/** Stage an owner-only plaintext mirror for the CLI/doctor contract. */
function stageMirrorFile(record, mirrorPath) {
  const mirrorDir = dirname(mirrorPath);
  mkdirSync(mirrorDir, { recursive: true, mode: 0o700 });
  chmodSync(mirrorDir, 0o700);
  const mirrorTemp = `${mirrorPath}.mirror-${randomUUID()}`;
  try {
    writeFileSync(mirrorTemp, JSON.stringify(record, null, 2), {
      encoding: "utf-8",
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    chmodSync(mirrorTemp, 0o600);
  } catch (error) {
    try { removeSessionFile(mirrorTemp); } catch { /* preserve the original write error */ }
    throw error;
  }
  return mirrorTemp;
}

/** Stage an owner-only file in the same directory as the active Session. */
export function createSessionCandidate(session, options = {}) {
  const mode = resolveStorageMode(options);
  const record = normalizeSessionRecord(session);

  if (mode.memoryOnly) {
    let staged = structuredClone(record);
    return {
      read: () => (staged ? structuredClone(staged) : null),
      publish: () => {
        if (staged) memorySessions.set(mode.shellId, structuredClone(staged));
      },
      dispose: () => {
        staged = null;
      },
    };
  }

  const sessionDir = dirname(mode.sessionFile);
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  chmodSync(sessionDir, 0o700);
  const candidatePath = `${mode.sessionFile}.candidate-${randomUUID()}`;
  const diskObject = mode.keyBuf ? encryptSessionPayload(record, mode.keyBuf) : record;
  try {
    writeFileSync(candidatePath, JSON.stringify(diskObject, null, 2), {
      encoding: "utf-8",
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    chmodSync(candidatePath, 0o600);
  } catch (error) {
    if (error?.code !== "EEXIST") {
      try { removeSessionFile(candidatePath); } catch { /* preserve the original write error */ }
    }
    throw error;
  }
  return {
    read: () => readSessionFile(candidatePath, mode),
    publish: () => {
      const mirrorTemp = mode.mirrorFile ? stageMirrorFile(record, mode.mirrorFile) : null;
      try {
        renameSync(candidatePath, mode.sessionFile);
        if (mirrorTemp) renameSync(mirrorTemp, mode.mirrorFile);
      } finally {
        if (mirrorTemp) {
          try { removeSessionFile(mirrorTemp); } catch { /* already renamed or best-effort cleanup */ }
        }
      }
    },
    dispose: () => removeSessionFile(candidatePath),
  };
}

export function saveSession(session, options = {}) {
  const candidate = createSessionCandidate(session, options);
  try {
    candidate.publish();
  } finally {
    candidate.dispose();
  }
}

export function clearSession(options = {}) {
  const mode = resolveStorageMode(options);
  if (mode.memoryOnly) {
    memorySessions.delete(mode.shellId);
    if (mode.mirrorFile) removeSessionFile(mode.mirrorFile);
    return;
  }
  removeSessionFile(mode.sessionFile);
  if (mode.mirrorFile && mode.mirrorFile !== mode.sessionFile) removeSessionFile(mode.mirrorFile);
}
