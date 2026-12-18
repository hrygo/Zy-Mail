/**
 * Extract attachments — API-first with .eml fallback.
 *
 * API mode (when unread-*.json has _api_source: "readMessage"):
 *   - Attachment metadata from JSON (filename, mimeType, size)
 *   - Binary download via ApiSession.downloadAttachment(mid, attachmentId)
 *   - Then same parser pipeline as before
 *
 * EML fallback (when no _api_source):
 *   - Original .eml parsing via postal-mime
 *
 * Two analysis modes:
 * --init   Process ALL emails (initialization)
 * default  P0/P1: deep parse; P2: save file without embedding local path refs
 *
 * Usage: node scripts/pipeline/extract-attachments.js [--init] [date-prefix]
 */
import { ApiSession } from "../../src/auth/api-session.js";
import { getDb, initSchema, closeDb } from "../../src/db/index.js";
import { upsertAttachmentMetadata } from "../../src/services/attachment-store.js";
import { categorizeAttachment } from "../../src/briefing.js";
import { parseAttachment } from "../../src/parsers/index.js";
import { paths } from "../../src/paths.js";
import PostalMime from "postal-mime";
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { resolve, extname, join, basename } from "node:path";

const DATA_DIR = paths.data;
const ATT_DIR = paths.attParsed;
const INIT_MODE = process.argv.includes("--init");
const VALID_LEVELS = new Set(["P0", "P1", "P2"]);

function persistedLevel(email) {
  return VALID_LEVELS.has(email?.level) ? email.level : "P2";
}

function getArgValue(args, flag) {
  const idx = args.indexOf(flag);
  return (idx !== -1 && idx + 1 < args.length) ? args[idx + 1] : null;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".bmp", ".svg", ".webp", ".ico"]);
function isImageExt(ext) {
  return IMAGE_EXTS.has(ext);
}



/** Find the latest unread-*.json file. */
function findEmailsFile(allFiles, posArgs) {
  if (posArgs[0]) {
    const arg = posArgs[0];
    const c = allFiles.filter(f => f === "unread-" + arg + ".json" || f.startsWith("unread-" + arg));
    return c.length ? resolve(paths.data, c[c.length - 1]) : null;
  }
  const u = allFiles.filter(f => f.startsWith("unread-") && f.endsWith(".json")).sort();
  return u.length ? resolve(paths.data, u[u.length - 1]) : null;
}

// ── API mode: download attachments via ApiSession ────────────

async function processApiAttachments(emails, session, db) {
const results = [];
let attCount = 0;


for (let i = 0; i < emails.length; i++) {
   const email = emails[i];
   const level = persistedLevel(email);
   const hasAttIds = email.attachment_ids && email.attachment_ids.length > 0;
    const hasAtt = email.attachments && email.attachments.length > 0;

    if (!hasAttIds && !hasAtt) {
      results.push({ ...email, level, attAnalysis: [] });
      continue;
    }

    if ((i + 1) % 20 === 0 || i === 0) {
      console.log("  [" + (i + 1) + "/" + emails.length + "] " + level + " " + (email.subject || "").slice(0, 30) + "...");
    }

    const isDeepAnalysis = level !== "P2" || INIT_MODE;
    const analyses = [];
    const dbRows = [];
    const emailAttDir = join(ATT_DIR, (email.message_id || "unknown").replace(/[<>]/g, "").slice(0, 30));
    mkdirSync(emailAttDir, { recursive: true });

    // attachment_ids comes from readMessage response (API mode)
    const attMeta = email.attachments || [];
    const attIds = email.attachment_ids || [];

   for (let j = 0; j < attMeta.length; j++) {
     const meta = attMeta[j];
     const attName = meta.filename || "unknown";
     const ext = extname(attName).toLowerCase();
      const expectedSize = meta.contentLength || meta.size || 0;

      if (expectedSize === 0) continue;

      const attachmentId = attIds[j];
      if (!attachmentId) continue;

      // Download via API
      let buffer;
      try {
        const dlResult = await session.downloadAttachment(email.api_mid || email.message_id || "", attachmentId);
        buffer = dlResult.buffer;
      } catch (e) {
        analyses.push({ filename: attName, mimeType: meta.mimeType || "", size: expectedSize, content: "", path: null, category: "error", status: "failed", error: e.message });
        continue;
      }

      const size = buffer.byteLength;
      const safeName = attName.replace(/[\\/:*?"<>|]/g, "_");
      const attPath = join(emailAttDir, `${j + 1}-${safeName}`);
      writeFileSync(attPath, Buffer.from(buffer));

      let text = "";
      let category = isImageExt(ext) ? "image" : "general";
      if (isDeepAnalysis && !isImageExt(ext)) {
        const parsed = await parseAttachment(attPath, { filename: attName, mimeType: meta.mimeType, size });
        text = parsed.text || "";
        category = categorizeAttachment(attName, text);
      }

      analyses.push({
        filename: attName, mimeType: meta.mimeType || "", size,
        content: isDeepAnalysis ? text.slice(0, 16000) : "",
        path: attPath, category,
      });

      dbRows.push({
        remoteId: attachmentId,
        filename: attName,
        mimeType: meta.mimeType || "",
        size,
        parsedPath: attPath,
        contentSummary: isDeepAnalysis ? text.slice(0, 500) : null,
        category,
      });
      attCount++;
    }

    if (dbRows.length > 0) {
      const emailRow = db.prepare("SELECT id FROM emails WHERE message_id = ? LIMIT 1").get(email.message_id);
      if (emailRow) upsertAttachmentMetadata(db, emailRow.id, dbRows);
    }
    results.push({ ...email, level, attAnalysis: analyses });
  }

  return { results, attCount };
}

// ── EML mode: original .eml parsing (browser fallback) ──────

async function processEmlAttachments(emails, emlFiles, db) {
  const results = [];
  let attCount = 0;

  for (let i = 0; i < emails.length; i++) {
   const email = emails[i];
   const level = persistedLevel(email);

    let emlEntry = null;
    const norm = s => s.replace(/[【】()（）\s]/g, "").replace(/^Re:?/, "").slice(0, 10);
    const target = norm(email.subject);
    for (const e of emlFiles) {
      if (norm(e.name).includes(target) || target.includes(norm(e.name))) {
        emlEntry = e; break;
      }
    }

    if (!emlEntry || !email.attachments || email.attachments.length === 0) {
      results.push({ ...email, level, attAnalysis: [] });
      continue;
    }

    const emlPath = join(emlEntry.dir, emlEntry.name);
    let raw;
    try { raw = readFileSync(emlPath, "utf-8"); } catch { continue; }

    const parsed = await new PostalMime().parse(raw);
    const analyses = [];
    const emailAttDir = join(ATT_DIR, emlEntry.name.replace(".eml", ""));
    mkdirSync(emailAttDir, { recursive: true });
    const dbRows = [];
    const isDeepAnalysis = level !== "P2" || INIT_MODE;

    for (const att of (parsed.attachments || [])) {
      const attName = att.filename || "unknown";
      const ext = extname(attName).toLowerCase();
      if (!att.content) continue;
      const size = att.content.byteLength || att.content.length || 0;
      if (size === 0) continue;

      const attPath = join(emailAttDir, attName.replace(/[\\/:*?"<>|]/g, "_"));
      writeFileSync(attPath, Buffer.from(att.content));

      let text = "";
      let category = isImageExt(ext) ? "image" : "general";
      if (isDeepAnalysis && !isImageExt(ext)) {
        ({ text } = await parseAttachment(attPath, { filename: attName, mimeType: att.mimeType, size }));
        category = categorizeAttachment(attName, text);
      }

      analyses.push({
        filename: attName, mimeType: att.mimeType, size,
        content: isDeepAnalysis ? text.slice(0, 16000) : "",
        path: attPath, category,
      });

      dbRows.push({
        filename: attName,
        mimeType: att.mimeType,
        size,
        parsedPath: attPath,
        contentSummary: isDeepAnalysis ? text.slice(0, 500) : null,
        category,
      });
      attCount++;
    }

    if (dbRows.length > 0) {
      const emailRow = db.prepare("SELECT id FROM emails WHERE eml_file = ? LIMIT 1").get(emlEntry.name);
      if (emailRow) upsertAttachmentMetadata(db, emailRow.id, dbRows);
    }
    results.push({ ...email, level, attAnalysis: analyses });
  }

  return { results, attCount };
}

// ── Main ─────────────────────────────────────────────────────

async function main() {
  const db = getDb();
  initSchema(db);
  try {
  mkdirSync(ATT_DIR, { recursive: true });

  const idArg = getArgValue(process.argv, "--id");
  const midArg = getArgValue(process.argv, "--mid");
  const subjectArg = getArgValue(process.argv, "--subject");
  const outputDirArg = getArgValue(process.argv, "--output-dir") || paths.downloads;

  if (idArg || midArg || subjectArg) {
    console.log("[extract] Targeted extraction mode activated.");
    let email = null;
    if (idArg) {
      email = db.prepare("SELECT id, api_mid, message_id, subject FROM emails WHERE id = ?").get(idArg);
    } else if (midArg) {
      email = db.prepare("SELECT id, api_mid, message_id, subject FROM emails WHERE message_id = ?").get(midArg);
    } else if (subjectArg) {
      email = db.prepare("SELECT id, api_mid, message_id, subject FROM emails WHERE subject LIKE ? ORDER BY date DESC LIMIT 1").get(`%${subjectArg}%`);
    }

    if (!email) {
      console.error("[extract] Error: Target email not found in database.");
      process.exit(1);
    }

    console.log(`[extract] Target email found: ID=${email.id}, Subject="${email.subject}"`);
    console.log("[extract] Initializing API session...");
    const session = new ApiSession();
    await session.init();

    console.log(`[extract] Fetching full email content from server (mid: ${email.api_mid || email.message_id})...`);
    const msg = await session.readMessage(email.api_mid || email.message_id);

    if (!msg.attachments || msg.attachments.length === 0) {
      console.log("[extract] No attachments (regular or large) found for this email.");
      return;
    }

    console.log(`[extract] Found ${msg.attachments.length} attachment(s). Downloading to: ${outputDirArg}...`);
    mkdirSync(outputDirArg, { recursive: true });

    const emailAttDir = join(ATT_DIR, (email.message_id || "unknown").replace(/[<>]/g, "").slice(0, 30));
    mkdirSync(emailAttDir, { recursive: true });
    const extractedMetadata = [];

    for (const att of msg.attachments) {
      const attName = att.filename || "unknown";
      const expectedSize = att.contentLength || 0;
      console.log(`  Downloading: ${attName} (${(expectedSize / 1024 / 1024).toFixed(2)} MB)...`);

      try {
        const dlResult = await session.downloadAttachment(msg.mid, att.id);
        const canonicalPath = join(emailAttDir, attName.replace(/[\\/:*?"<>|]/g, "_"));
        const savePath = join(outputDirArg, attName.replace(/[\\/:*?"<>|]/g, "_"));
        
        // Write to canonical directory
        writeFileSync(canonicalPath, Buffer.from(dlResult.buffer));
        // Write a copy to user-facing directory
        writeFileSync(savePath, Buffer.from(dlResult.buffer));
        
        console.log(`    Saved to: ${savePath}`);
        console.log(`    Canonical: ${canonicalPath}`);

        // Parse content
        let text = "";
        let category = "general";
        try {
          const parsed = await parseAttachment(canonicalPath, { filename: attName, mimeType: dlResult.contentType || att.contentType, size: dlResult.buffer.byteLength });
          text = parsed.text || "";
          category = categorizeAttachment(attName, text);
        } catch (pe) {
          console.warn(`    Warning: Failed to parse attachment content: ${pe.message}`);
        }

        extractedMetadata.push({
          remoteId: att.id,
          filename: attName,
          mimeType: dlResult.contentType || att.contentType || "",
          size: dlResult.buffer.byteLength,
          parsedPath: canonicalPath,
          contentSummary: text.slice(0, 500) || null,
          category,
        });
      } catch (de) {
        console.error(`    Error downloading ${attName}: ${de.message}`);
      }
    }

    if (extractedMetadata.length > 0) {
      upsertAttachmentMetadata(db, email.id, extractedMetadata);
    }

    console.log("[extract] Targeted extraction completed successfully.");
    return;
  }

  const allFiles = readdirSync(DATA_DIR);
  const posArgs = process.argv.slice(2).filter(a => a !== "--init");
  const emailsFile = findEmailsFile(allFiles, posArgs);

  if (!emailsFile) {
    console.error("No unread-*.json found. Run fetch-unread.js first.");
    process.exit(1);
  }
  console.log("Using: " + basename(emailsFile));
  console.log("Mode: " + (INIT_MODE ? "INIT (all emails)" : "DAILY (P0/P1 deep, P2 path-only)"));

  let emails;
  try { emails = JSON.parse(readFileSync(emailsFile, "utf-8")); }
  catch { console.error("Invalid JSON in", emailsFile); process.exit(1); }

  const isApiMode = emails.length > 0 && emails[0]._api_source === "readMessage";
  console.log("Source: " + (isApiMode ? "API (readMessage)" : "EML (browser download)"));

  const p0p1Count = emails.filter(e => persistedLevel(e) !== "P2").length;
  console.log(emails.length + " emails: " + p0p1Count + " P0/P1 (deep), " + (emails.length - p0p1Count) + " P2 (path only)");

  if (emails.length === 0) {
    writeFileSync(paths.attAnalysis, "[]", "utf-8");
    return;
  }

  let output;
  if (isApiMode) {
    console.log("[API] Initializing session for attachment download...");
    const session = new ApiSession();
    await session.init();
    output = await processApiAttachments(emails, session, db);
  } else {
    const batchBase = basename(emailsFile, ".json").replace(/^unread-/, "batch-");
    const inboxDir = resolve(paths.data, "inbox");
    const batchDirs = readdirSync(inboxDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && d.name.startsWith(batchBase))
      .map(d => d.name).sort();

    if (batchDirs.length === 0) {
      console.error("No batch directories matching " + batchBase + " in inbox/");
      process.exit(1);
    }

    const allEmlFiles = [];
    for (const dir of batchDirs) {
      const dirPath = resolve(inboxDir, dir);
      for (const f of readdirSync(dirPath)) {
        if (f.endsWith(".eml")) allEmlFiles.push({ name: f, dir: dirPath });
      }
    }
    console.log("EML files: " + allEmlFiles.length);
    output = await processEmlAttachments(emails, allEmlFiles, db);
  }

  const outPath = paths.attAnalysis;
  writeFileSync(outPath, JSON.stringify(output.results, null, 2), "utf-8");
  console.log("\nDone: " + output.results.length + " emails, " + output.attCount + " attachments -> " + outPath);
  } finally {
    closeDb();
  }
}

main().catch(e => { console.error("Fatal:", e); process.exit(1); });
