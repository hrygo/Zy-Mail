import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, extname } from "node:path";
import { createHash } from "node:crypto";
import { parseFragment } from "parse5";
import { ApiSession } from "../../../auth/api-session.js";
import { config } from "../../../config.js";
import { bumpWebuiDataVersion } from "../../../db/index.js";
import { paths } from "../../../paths.js";
import { upsertAttachmentMetadata } from "../../../services/attachment-store.js";
import { resolveStoredAttachmentPath, toPortableAttachmentPath, toStoredAttachmentPath } from "../../../services/attachment-path.js";
import { readAttachment } from "./attachment-reader.js";

const MIME_MAP = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".heif": "image/heif",
};

const MAX_REMOTE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_DATA_URI_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_COREMAIL_PART_LENGTH = 512;
const DEFAULT_IMAGE_FETCH_TIMEOUT_MS = 30_000;
const LEGACY_INLINE_KEY_LENGTH = "inline-".length + 32;
const GENERATED_IMAGE_ID = /^(?:inline-[a-f0-9]{64}|data-[a-f0-9]{16})$/;
const INLINE_CACHE_FILENAME = /^(inline-(?:[a-f0-9]{32}|[a-f0-9]{16}))\.[a-z0-9]+$/;

function imageError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Resolve an image URL and require the exact configured Coremail HTTPS origin. */
export function validateCoremailImageUrl(imageUrl, configuredBase) {
  let base;
  try {
    base = new URL(String(configuredBase || ""));
  } catch {
    throw imageError("INVALID_IMAGE_ORIGIN", "Configured Coremail image origin is invalid");
  }
  if (base.protocol !== "https:") {
    throw imageError("INVALID_IMAGE_ORIGIN", "Coremail image origin must use HTTPS");
  }

  let candidate;
  try {
    candidate = new URL(String(imageUrl || ""), base);
  } catch {
    throw imageError("INVALID_IMAGE_URL", "Invalid image URL");
  }
  if (candidate.protocol !== "https:" || candidate.origin !== base.origin) {
    throw imageError("INVALID_IMAGE_ORIGIN", "Image URL is outside the configured Coremail origin");
  }
  return candidate;
}

function getQueryValuesPreservingPlus(url, name) {
  const rawSearch = url.search.startsWith("?") ? url.search.slice(1) : url.search;
  return new URLSearchParams(rawSearch.replace(/\+/g, "%2B")).getAll(name);
}

export function getMimeType(filename, defaultMime = "image/png") {
  const ext = extname(filename || "").toLowerCase();
  return MIME_MAP[ext] || defaultMime;
}

function sniffImageMime(buffer) {
  const bytes = Buffer.from(buffer || []);
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString() === "GIF87a" || bytes.subarray(0, 6).toString() === "GIF89a")) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") return "image/webp";
  if (bytes.length >= 2 && bytes.subarray(0, 2).toString() === "BM") return "image/bmp";
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x00, 0x00, 0x01, 0x00]))) return "image/x-icon";
  if (bytes.length >= 4 && (bytes.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00])) || bytes.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a])))) return "image/tiff";
  // ISO BMFF (AVIF/HEIC/HEIF): box size + "ftyp" at offset 4, brand at 8.
  if (bytes.length >= 16 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = bytes.subarray(8, 12).toString("ascii");
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand)) return "image/heic";
  }
  return null;
}

function normalizeAttachmentSelector(value) {
  const raw = String(value || "").trim();
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw imageError("INVALID_ATTACHMENT_SELECTOR", "Invalid attachment selector");
  }
  if (!decoded || /[\\/\u0000]/.test(decoded)) {
    throw imageError("INVALID_ATTACHMENT_SELECTOR", "Invalid attachment selector");
  }
  return decoded;
}

function findAttachmentRow(db, emailId, value) {
  const selector = normalizeAttachmentSelector(value);
  const baseName = selector.split("@")[0];
  return db.prepare(
    "SELECT id, email_id, remote_id, filename, mime_type, parsed_path FROM attachments WHERE email_id = ? AND (id = ? OR remote_id IN (?, ?) OR filename IN (?, ?)) ORDER BY id LIMIT 1",
  ).get(emailId, selector, selector, baseName, selector, baseName);
}

function attachmentRoots() {
  return [paths.attParsed, paths.attachments].filter(Boolean);
}

/**
 * Read an already extracted inline image.  This function is used by GET
 * routes and is deliberately read-only: a cache miss never opens a session,
 * downloads a remote part, writes a file, or updates SQLite.
 */
export async function getAttachmentImage(db, emailId, attIdOrCid) {
  const row = findAttachmentRow(db, emailId, attIdOrCid);
  if (!row) throw imageError("IMAGE_NOT_AVAILABLE", "Inline image is not available locally");
  return readLocalAttachmentImage(db, row.id);
}

function readLocalAttachmentImage(db, attachmentId) {
  const result = readAttachment(db, attachmentId, {
    download: false,
    roots: attachmentRoots(),
    root: paths.attachments,
  });
  if (result.previewKind !== "image") throw imageError("IMAGE_NOT_AVAILABLE", "Inline image is not a safe local image");
  return { buffer: result.buffer, contentType: result.contentType };
}

/**
 * Explicit pipeline-only image extraction (attachment download via ApiSession).
 * Unlike downloadCoremailImage, omitting the session calls init(), which may
 * launch a browser login — pipeline callers must pass an initialized session.
 * WebUI routes must call getAttachmentImage.
 */
export async function downloadAttachmentImage(db, emailId, attIdOrCid, session = null) {
  const row = findAttachmentRow(db, emailId, attIdOrCid);
  if (!row) throw imageError("IMAGE_NOT_AVAILABLE", "Inline image attachment metadata is missing");
  const email = db.prepare("SELECT id, message_id, api_mid FROM emails WHERE id = ?").get(emailId);
  return downloadImageAttachmentRow(db, email, row, session);
}

async function downloadImageAttachmentRow(db, email, row, session) {
  if (!email || (!email.api_mid && !email.message_id) || !row.remote_id) {
    throw imageError("IMAGE_NOT_AVAILABLE", "Inline image metadata is incomplete");
  }
  const activeSession = session || new ApiSession();
  if (!session) await activeSession.init();
  const downloaded = await activeSession.downloadAttachment(email.api_mid || email.message_id, row.remote_id);
  if (!downloaded?.buffer) throw imageError("IMAGE_NOT_AVAILABLE", "Failed to download inline image");
  const buffer = Buffer.from(downloaded.buffer);
  // Require a recognized raster signature. Falling back to the server-declared
  // contentType would accept SVG (script-capable) into the local cache, where
  // it can never be served anyway — contradicting decodeDataUriImage's stance.
  const contentType = sniffImageMime(buffer);
  if (!contentType) throw imageError("IMAGE_NOT_AVAILABLE", "Downloaded part is not a supported raster image");

  const outputDir = join(paths.attachments, "inline");
  mkdirSync(outputDir, { recursive: true });
  const safeName = String(row.filename || `attachment-${row.id}`).replace(/[^a-zA-Z0-9._-]/g, "_");
  const outputPath = join(outputDir, `${email.id}_${row.id}_${safeName || "image"}`);
  writeFileSync(outputPath, buffer);
  const parsedPath = toStoredAttachmentPath(outputPath, { root: paths.attachments });
  db.transaction(() => {
    const updated = db.prepare(`
      UPDATE attachments
      SET parsed_path = @parsedPath, mime_type = @contentType, size = @size
      WHERE id = @id
        AND (parsed_path IS NOT @parsedPath OR mime_type IS NOT @contentType OR size IS NOT @size)
    `).run({ parsedPath, contentType, size: buffer.byteLength, id: row.id });
    // These metadata fields are outside the mail search generation trigger.
    if (updated.changes > 0) bumpWebuiDataVersion(db);
  })();
  return { buffer, contentType, path: outputPath };
}

function responseHeader(response, name) {
  return response?.headers?.get?.(name) || response?.headers?.[name] || "";
}

function imageExtension(contentType) {
  const normalized = String(contentType || "").split(";", 1)[0].trim().toLowerCase();
  return normalized === "image/jpeg" ? ".jpg"
    : normalized === "image/gif" ? ".gif"
      : normalized === "image/webp" ? ".webp"
        : normalized === "image/bmp" ? ".bmp"
          : normalized === "image/x-icon" ? ".ico"
            : normalized === "image/avif" ? ".avif"
              : normalized === "image/heic" ? ".heic"
                : ".png";
}

function inlineRemoteId(mid, part) {
  return `inline-${createHash("sha256").update(mid).update("\0").update(part).digest("hex")}`;
}

function resolveCoremailImageUrl(imageUrl, base) {
  const cleanUrl = String(imageUrl || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"');
  return validateCoremailImageUrl(cleanUrl, base);
}

function getCoremailImageSelector(urlObj, invalidEndpointCode = "INVALID_IMAGE_ENDPOINT") {
  const funcs = getQueryValuesPreservingPlus(urlObj, "func");
  const mids = getQueryValuesPreservingPlus(urlObj, "mid");
  const parts = getQueryValuesPreservingPlus(urlObj, "part");
  if (urlObj.pathname !== "/coremail/s" || funcs.length !== 1 || funcs[0] !== "mbox:getMessageData") {
    throw imageError(invalidEndpointCode, "Coremail image endpoint is not allowed");
  }
  const mid = mids[0];
  const part = parts[0];
  const unsafeSelector = (value) => !value || /[\\/\u0000-\u001f\u007f]/.test(value);
  if (
    mids.length !== 1
    || parts.length !== 1
    || unsafeSelector(mid)
    || unsafeSelector(part)
    || part.length > MAX_COREMAIL_PART_LENGTH
  ) {
    throw imageError("IMAGE_NOT_AVAILABLE", "Coremail image selector is incomplete");
  }
  return { mid, part };
}

function* htmlImageSources(html) {
  // parse5 reads inert HTML and decodes attribute entities without loading resources.
  if (!html) return;
  const pending = [parseFragment(html)];
  while (pending.length) {
    const node = pending.pop();
    if (node.tagName === "img") {
      for (const { name, value } of node.attrs) {
        if ((name === "src" || name === "_src") && value) yield value;
      }
    }
    const children = node.childNodes || [];
    for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
  }
}

function tryReadLocalAttachmentImage(db, row) {
  if (!row) return null;
  try {
    return readLocalAttachmentImage(db, row.id);
  } catch {
    return null;
  }
}

function inlineCacheIdentity(storedPath) {
  const portablePath = toPortableAttachmentPath(storedPath, { root: paths.attachments });
  const match = /^inline\/(\d+)_(.+)$/.exec(portablePath);
  const key = match && INLINE_CACHE_FILENAME.exec(match[2])?.[1];
  return key ? { emailId: Number(match[1]), key } : null;
}

function isGeneratedImageRow(row) {
  return GENERATED_IMAGE_ID.test(row.remote_id) || inlineCacheIdentity(row.parsed_path) !== null;
}

function readCachedCoremailImage(db, email, { mid, part }) {
  const byRemoteId = db.prepare(
    "SELECT id, parsed_path FROM attachments WHERE email_id = ? AND remote_id = ? ORDER BY id LIMIT 2",
  );
  const remoteId = inlineRemoteId(mid, part);
  const scoped = tryReadLocalAttachmentImage(db, byRemoteId.get(email.id, remoteId));
  if (scoped) return scoped;

  const [row, duplicate] = byRemoteId.all(email.id, part);
  if (!row || duplicate) return null;

  // Older releases used bare part IDs. The generated path retains the cache
  // identity even when ordinary attachment sync refreshes the row's filename.
  const identity = inlineCacheIdentity(row.parsed_path);
  if (identity) {
    const legacyKey = remoteId.slice(0, LEGACY_INLINE_KEY_LENGTH);
    return identity.emailId === email.id && identity.key === legacyKey
      ? tryReadLocalAttachmentImage(db, row)
      : null;
  }
  if (email.api_mid !== mid || GENERATED_IMAGE_ID.test(part)) return null;
  return tryReadLocalAttachmentImage(db, row);
}

/**
 * Explicit Coremail URL extraction with an authenticated remote GET and
 * persistence. Used by the pipeline (backfill-images / fetch-unread) and, on
 * local cache miss, by proxyCoremailImage. Never launches a browser: without
 * an explicit session it uses only a persisted session (loadPersisted) and
 * fails fast when none is available.
 */
export async function downloadCoremailImage(imageUrl, db, session = null, options = {}) {
  const urlObj = resolveCoremailImageUrl(imageUrl, config.webmail.base);
  const { mid, part } = getCoremailImageSelector(urlObj);

  const localEmailId = Number(options?.emailId);
  // The emailId option exists precisely for legacy HTML whose URL mid does not
  // match any locally stored identifier (no api_mid): the caller pins the
  // email, and the fetch remains origin/endpoint-bound with a raster-signature
  // gate before anything is persisted.
  const email = Number.isSafeInteger(localEmailId) && localEmailId > 0
    ? db?.prepare("SELECT id FROM emails WHERE id = ?").get(localEmailId)
    : db?.prepare("SELECT id FROM emails WHERE api_mid = ? OR message_id = ?").get(mid, mid);
  if (!email) throw imageError("IMAGE_NOT_AVAILABLE", "Coremail image email is not available locally");

  const activeSession = session || new ApiSession();
  // Never launch a browser from an image fetch: a persisted session is the
  // only acceptable credential source. A stale session fails fast (the caller
  // maps it to a 404) and the next keepalive/patrol rotation refreshes the
  // session file so a later retry succeeds.
  if (!session && !activeSession.loadPersisted()) {
    throw imageError("IMAGE_NOT_AVAILABLE", "Coremail session is not available locally");
  }
  const controller = new AbortController();
  const requestedTimeoutMs = Number(options?.timeoutMs);
  const timeoutMs = Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0
    ? requestedTimeoutMs
    : DEFAULT_IMAGE_FETCH_TIMEOUT_MS;
  let reader = null;
  let timer = null;
  let timedOut = false;
  let rejectTimeout;
  const timeoutPromise = new Promise((_, reject) => {
    rejectTimeout = reject;
  });
  timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    try {
      const cancellation = reader?.cancel?.();
      cancellation?.catch?.(() => {});
    } finally {
      rejectTimeout?.(imageError("IMAGE_FETCH_TIMEOUT", "Coremail image download timed out"));
    }
  }, timeoutMs);

  try {
    let response;
    try {
      response = await Promise.race([
        fetch(urlObj.toString(), {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            Cookie: activeSession.cookieString || "",
            Referer: `${new URL(config.webmail.base).origin}/XT5/index.jsp?sid=${encodeURIComponent(activeSession.sid || "")}`,
          },
        }),
        timeoutPromise,
      ]);
    } catch (error) {
      if (timedOut || error?.code === "IMAGE_FETCH_TIMEOUT") {
        throw imageError("IMAGE_FETCH_TIMEOUT", "Coremail image download timed out");
      }
      if (controller.signal.aborted) throw imageError("IMAGE_TOO_LARGE", "Coremail image exceeds the size limit");
      throw imageError("IMAGE_FETCH_FAILED", "Coremail image download failed");
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.();
      controller.abort();
      throw imageError("IMAGE_REDIRECT_FORBIDDEN", "Coremail image redirects are not allowed");
    }
    if (!response.ok) {
      await response.body?.cancel?.();
      throw imageError("IMAGE_FETCH_FAILED", "Coremail image download failed");
    }
    const declaredType = responseHeader(response, "content-type").split(";", 1)[0].trim().toLowerCase();
    const declaredImage = /^image\/(?:png|jpeg|gif|webp|bmp|x-icon|avif|heic)$/.test(declaredType);
    const genericBinary = !declaredType || declaredType === "application/octet-stream" || declaredType === "binary/octet-stream";
    if (!declaredImage && !genericBinary) {
      await response.body?.cancel?.();
      throw imageError("IMAGE_NOT_IMAGE", "Coremail response is not an image");
    }
    const declaredLength = Number(responseHeader(response, "content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_REMOTE_IMAGE_BYTES) {
      await response.body?.cancel?.();
      controller.abort();
      throw imageError("IMAGE_TOO_LARGE", "Coremail image exceeds the size limit");
    }

    reader = response.body?.getReader?.();
    if (!reader) throw imageError("IMAGE_FETCH_FAILED", "Coremail image response has no body");
    const chunks = [];
    let total = 0;
    while (true) {
      let result;
      try {
        result = await Promise.race([reader.read(), timeoutPromise]);
      } catch (error) {
        if (timedOut || error?.code === "IMAGE_FETCH_TIMEOUT") {
          throw imageError("IMAGE_FETCH_TIMEOUT", "Coremail image download timed out");
        }
        throw error;
      }
      const { done, value } = result;
      // A real Web Stream's reader.cancel() (fired by the timeout handler)
      // resolves the pending read() with {done:true} before the timeout
      // promise settles the race — so a timed-out stream looks like a clean
      // EOF here. Refuse the truncated body: persisting it would poison the
      // cache with a permanently broken image.
      if (timedOut) throw imageError("IMAGE_FETCH_TIMEOUT", "Coremail image download timed out");
      if (done) break;
      const chunk = Buffer.from(value || []);
      total += chunk.byteLength;
      if (total > MAX_REMOTE_IMAGE_BYTES) {
        await reader.cancel?.();
        controller.abort();
        throw imageError("IMAGE_TOO_LARGE", "Coremail image exceeds the size limit");
      }
      chunks.push(chunk);
    }

    const buffer = Buffer.concat(chunks, total);
    const sniffedType = sniffImageMime(buffer);
    // Coremail can label an image with the wrong image/* MIME type. Once the
    // response is known to be an image, persist the type from its signature so
    // the local cache and browser response stay consistent with the bytes.
    if (!sniffedType) {
      throw imageError("IMAGE_NOT_IMAGE", "Coremail response is not a valid image");
    }

    const remoteId = inlineRemoteId(mid, part);
    const cacheKey = remoteId.slice(0, LEGACY_INLINE_KEY_LENGTH);
    const extension = imageExtension(sniffedType);
    const outputDir = join(paths.attachments, "inline");
    mkdirSync(outputDir, { recursive: true });
    const filename = `${cacheKey}${extension}`;
    const outputPath = join(outputDir, `${email.id}_${filename}`);
    writeFileSync(outputPath, buffer);
    const storedPath = toStoredAttachmentPath(outputPath, { root: paths.attachments });
    const existing = db.prepare("SELECT id FROM attachments WHERE email_id = ? AND remote_id = ?").get(email.id, remoteId);
    if (existing) {
      db.prepare("UPDATE attachments SET filename = ?, mime_type = ?, size = ?, parsed_path = ? WHERE id = ?")
        .run(filename, sniffedType, buffer.byteLength, storedPath, existing.id);
    } else {
      db.prepare("INSERT INTO attachments (email_id, remote_id, filename, mime_type, size, parsed_path) VALUES (?, ?, ?, ?, ?, ?)")
        .run(email.id, remoteId, filename, sniffedType, buffer.byteLength, storedPath);
    }
    return { buffer, contentType: sniffedType, path: outputPath };
  } finally {
    clearTimeout(timer);
    rejectTimeout = null;
  }
}

/**
 * Proxies an authenticated Coremail Webmail image URL (e.g. /coremail/s?func=mbox:getMessageData&mid=...&part=...)
 * using the active ApiSession sid + cookies. Decodes HTML entities (&amp; -> &) and
 * auto-resolves mid/part queries against local attachments.
 *
 * Two-level resolution:
 * 1. Fast path — serve a verified cached image or the exact same-mail attachment.
 * 2. On miss — one-time authenticated fetch with a persisted session only
 *    (loadPersisted; never a browser launch, bounded by the endpoint/origin
 *    pins and size/timeout caps in downloadCoremailImage), persisted to disk
 *    + DB so subsequent requests hit the fast path. Concurrent misses for the
 *    same mid/part share one in-flight fetch. A stale session fails fast with
 *    IMAGE_NOT_AVAILABLE; the next keepalive/patrol rotation refreshes the
 *    session file and the retry succeeds.
 */
const inflightImageFetches = new Map();
export async function proxyCoremailImage(imageUrl, db = null, options = {}) {
  const base = config.webmail.base;
  const urlObj = resolveCoremailImageUrl(imageUrl, base);
  const selector = getCoremailImageSelector(urlObj, "IMAGE_NOT_AVAILABLE");
  const { mid, part } = selector;
  let emailRow = null;
  if (db) {
    if (options.emailId !== undefined) {
      const id = Number(options.emailId);
      const row = Number.isSafeInteger(id) && id > 0
        ? db.prepare("SELECT id, api_mid, html_body FROM emails WHERE id = ?").get(id)
        : null;
      const belongs = [...htmlImageSources(row?.html_body)].some((source) => {
        try { return new URL(source, base).href === urlObj.href; } catch { return false; }
      });
      if (!row || !belongs) throw imageError("IMAGE_NOT_AVAILABLE", "Image is not referenced by this email");
      emailRow = row;
    } else {
      emailRow = db.prepare("SELECT id, api_mid FROM emails WHERE api_mid = ? OR message_id = ?").get(mid, mid);
    }
    if (emailRow) {
      const cached = readCachedCoremailImage(db, emailRow, selector);
      if (cached) return cached;
    }

    const inflightKey = `${emailRow?.id || ""}\0${mid}\0${part}`;
    let pending = inflightImageFetches.get(inflightKey);
    if (!pending) {
      const session = new ApiSession();
      if (session.loadPersisted()) {
        pending = downloadCoremailImage(imageUrl, db, session, { emailId: emailRow?.id })
          .finally(() => { inflightImageFetches.delete(inflightKey); });
        inflightImageFetches.set(inflightKey, pending);
      }
    }
    if (pending) {
      try {
        return await pending;
      } catch (err) {
        // Stale session / network failure / non-image: fail fast, never refresh.
        console.warn("[image-proxy] proxy fetch failed:", err?.code, err?.message);
      }
    }
  }
  throw imageError("IMAGE_NOT_AVAILABLE", "Coremail image is not available locally");
}

/**
 * Decode a `data:image/...;base64,...` URI into raw bytes. Returns null for
 * anything that is not a whitelisted raster image — SVG is rejected because
 * it can carry scripts, matching the frontend sanitizer's stance.
 */
export function decodeDataUriImage(dataUri) {
  const match = String(dataUri || "").match(/^data:image\/(?:png|jpeg|gif|webp|bmp|x-icon);base64,([A-Za-z0-9+/=]+)$/i);
  if (!match) return null;
  // Enforce the size cap on the ENCODED length before decoding: base64 is 4/3
  // the byte size, so an oversized payload never allocates the full decoded
  // buffer on the GET/backfill read path.
  const maxEncodedBytes = Math.ceil(MAX_DATA_URI_IMAGE_BYTES * 4 / 3);
  if (match[1].length === 0 || match[1].length > maxEncodedBytes) return null;
  let buffer;
  try {
    buffer = Buffer.from(match[1], "base64");
  } catch {
    return null;
  }
  const mimeType = sniffImageMime(buffer);
  if (!mimeType || !mimeType.startsWith("image/")) return null;
  return { buffer, mimeType };
}

/**
 * Persist an inline image (from a data URI) into the local inline cache and
 * register it as an attachment row so the existing
 * /api/emails/:id/attachments/:attId/image route can serve it. Content-hash
 * naming makes repeated rewrites idempotent (upsert matches remote_id).
 */
export function persistInlineImage(db, emailId, buffer, mimeType) {
  const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 16);
  const remoteId = `data-${hash}`;
  const extension = imageExtension(mimeType);
  const filename = `inline-${hash}${extension}`;
  const outputDir = join(paths.attachments, "inline");
  mkdirSync(outputDir, { recursive: true });
  const outputPath = join(outputDir, `${emailId}_${filename}`);
  if (!existsSync(outputPath)) writeFileSync(outputPath, buffer);
  if (db) {
    upsertAttachmentMetadata(db, emailId, [{
      remoteId,
      filename,
      mimeType,
      size: buffer.byteLength,
      parsedPath: outputPath,
    }], { root: paths.attachments });
  }
  return { remoteId, filename, path: outputPath };
}

/**
 * Pre-processes HTML body before rendering in iframe:
 * 1. Rewrites data:image base64 URIs (src or _src) → local attachment image API
 * 2. Promotes `_src` placeholder attributes to `src` so Coremail delayed-load
 *    images are handled by the same pipeline as regular images
 * 3. Rewrites cid:image.png → /api/emails/:id/attachments/:attId/image
 * 4. Rewrites /coremail/... or the configured Coremail origin → /api/proxy/image?url=...
 * 5. Cleans &amp; entity encoding in src attributes
 * 6. Appends data-original-src so frontend iframe script accurately identifies source
 *
 * `db` is required for data URI rewrites (they persist a local cache + row);
 * when absent, data URIs are left untouched rather than half-rewritten.
 */
export function rewriteHtmlImages(html, emailId, attachments = [], db = null) {
  if (!html || typeof html !== "string") return html;

  let rewritten = html;

  // 1. Rewrite data:image URIs — decode once, persist to the inline cache,
  //    then point src at the local attachment-image route. Upsert is keyed on
  //    the content hash so re-rendering the same email never duplicates rows.
  //    Tag-level processing removes every src/_src attribute first, so an img
  //    carrying both a remote src and a data _src cannot end up with two src
  //    attributes (browsers honor the first, letting the external URL win).
  if (db) {
    rewritten = rewritten.replace(/<img\b[^>]*>/gi, (tag) => {
      const dataMatch = tag.match(/\b(?:_src|src)=["'](data:image\/[^"']+)["']/i);
      if (!dataMatch) return tag;
      const decoded = decodeDataUriImage(dataMatch[1]);
      if (!decoded) return tag;
      const { remoteId } = persistInlineImage(db, emailId, decoded.buffer, decoded.mimeType);
      const cleanAttrs = tag
        .replace(/^\s*<img\b/i, "")
        .replace(/\/?>$/, "")
        .replace(/\s*(?:src|_src|data-original-src)=["'][^"']*["']/gi, "");
      return `<img${cleanAttrs} src="/api/emails/${emailId}/attachments/${encodeURIComponent(remoteId)}/image" data-original-src="data-uri">`;
    });
  }

  // 2. Promote `_src` placeholders on images that have no real src yet. Data
  //    URIs were rewritten above (or left untouched when db is absent — never
  //    promote them, the frontend sanitizer rejects data: sources); anything
  //    else is a remote/relative URL that the regular rewrites below (or the
  //    frontend external-image blocker) will handle.
  rewritten = rewritten.replace(/<img\b(?![^>]*\bsrc=)([^>]*?)\s_src=["'](?!data:image)([^"']+)["']/gi,
    (match, attrs, placeholder) => `<img${attrs} src="${placeholder}"`);

  // 3. Rewrite cid: URLs (handles optional quotes and @suffixes)
  rewritten = rewritten.replace(/src=["']?cid:([^"' >]+)["']?/gi, (match, cidName) => {
    const rawCid = cidName.replace(/&amp;/g, "&").trim();
    const baseCid = rawCid.split("@")[0].toLowerCase();

    // Match against known attachments
    const att = attachments.find((a) => {
      if (!a.filename) return false;
      const fn = String(a.filename).toLowerCase();
      return fn === baseCid || fn === rawCid.toLowerCase() || fn.includes(baseCid) || baseCid.includes(fn) || String(a.id) === rawCid;
    });

    const targetId = att?.remote_id || att?.id || rawCid;
    return `src="/api/emails/${emailId}/attachments/${encodeURIComponent(targetId)}/image" data-original-src="${encodeURIComponent('cid:' + rawCid)}"`;
  });

  // 2. Rewrite Coremail relative or absolute image URLs
  const webmailBase = config.webmail.base;
  const baseObj = new URL(webmailBase);
  const domainPattern = baseObj.hostname.replace(/\./g, "\\.");

  // Match /coremail/... relative paths
  rewritten = rewritten.replace(/src=["'](\/coremail\/[^"']+)["']/gi, (match, relPath) => {
    const cleanRel = relPath.replace(/&amp;/g, "&");
    const fullUrl = webmailBase + cleanRel;
    return `src="/api/proxy/image?emailId=${emailId}&amp;url=${encodeURIComponent(fullUrl)}" data-original-src="${encodeURIComponent(cleanRel)}"`;
  });

  // Match http(s)://.../coremail/... absolute paths
  const absRegex = new RegExp(`src=["'](https?:\\/\\/[^"']*${domainPattern}\\/coremail\\/[^"']+)["']`, "gi");
  rewritten = rewritten.replace(absRegex, (match, absUrl) => {
    const cleanAbs = absUrl.replace(/&amp;/g, "&");
    return `src="/api/proxy/image?emailId=${emailId}&amp;url=${encodeURIComponent(cleanAbs)}" data-original-src="${encodeURIComponent(cleanAbs)}"`;
  });

  return rewritten;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".bmp", ".svg", ".webp", ".ico"]);
function isImageFilename(fn) {
  if (!fn) return false;
  const ext = extname(fn).toLowerCase();
  return IMAGE_EXTS.has(ext);
}

/**
 * Pre-downloads all inline images and image attachments for a given email to local disk.
 */
export async function downloadImagesForEmail(db, emailId, session = null) {
  const email = db.prepare("SELECT id, message_id, api_mid, html_body FROM emails WHERE id = ?").get(emailId);
  if (!email) return 0;

  let downloadedCount = 0;

  // 1. Download image attachments
  const atts = db.prepare("SELECT * FROM attachments WHERE email_id = ?").all(emailId);
  for (const att of atts) {
    if (!isImageFilename(att.filename) && !att.mime_type?.startsWith("image/")) continue;
    if (isGeneratedImageRow(att)) continue;
    const localPath = resolveStoredAttachmentPath(att.parsed_path, { root: paths.attachments });
    if (localPath && existsSync(localPath)) continue;
    try {
      await downloadImageAttachmentRow(db, email, att, session);
      downloadedCount++;
    } catch { /* ignore */ }
  }

  // 2. Download uncached inline images. Coremail uses both src and _src.
  for (const source of htmlImageSources(email.html_body)) {
    if (source.startsWith("data:image/")) {
      const decoded = decodeDataUriImage(source);
      if (decoded) {
        try {
          persistInlineImage(db, emailId, decoded.buffer, decoded.mimeType);
          downloadedCount++;
        } catch { /* ignore */ }
      }
    } else if (source.startsWith("cid:")) {
      try {
        await downloadAttachmentImage(db, emailId, source.slice(4).trim(), session);
        downloadedCount++;
      } catch { /* ignore */ }
    } else if (source.includes("/coremail/") || source.includes("getMessageData")) {
      try {
        const url = resolveCoremailImageUrl(source, config.webmail.base);
        const selector = getCoremailImageSelector(url);
        if (readCachedCoremailImage(db, email, selector)) continue;
        await downloadCoremailImage(source, db, session, { emailId });
        downloadedCount++;
      } catch { /* ignore */ }
    }
  }

  return downloadedCount;
}
