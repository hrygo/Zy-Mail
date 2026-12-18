/**
 * Backfill images — pre-downloads all inline images and image attachments to local disk.
 *
 * Delegates to downloadImagesForEmail (image-proxy.js), the single source of
 * truth for image caching. It covers:
 * 1. Image attachments (.png/.jpg/.gif/.webp/.bmp/.ico/.tif/.avif/.heic) recorded in `attachments`
 * 2. Inline images referenced in `html_body` — cid:..., /coremail/... URLs,
 *    _src placeholders (Coremail XT5 delayed-load), and data:image URIs
 *    (decoded locally, zero network)
 *
 * Usage:
 *   node scripts/pipeline/backfill-images.js [--limit N] [--since YYYY-MM-DD] [--id N]
 *   zy-mail backfill-images [--limit N]
 */
import { getDb, initSchema, closeDb } from "../../src/db/index.js";
import { ApiSession } from "../../src/auth/api-session.js";
import { downloadImagesForEmail } from "../../src/webui/services/image-proxy.js";

function getArgValue(args, flag) {
  const idx = args.indexOf(flag);
  return (idx !== -1 && idx + 1 < args.length) ? args[idx + 1] : null;
}

async function main() {
  const db = getDb();
  initSchema(db);

  const limitArg = getArgValue(process.argv, "--limit");
  const sinceArg = getArgValue(process.argv, "--since");
  const idArg = getArgValue(process.argv, "--id");

  let query = "SELECT id, message_id, api_mid, subject, date, html_body FROM emails WHERE 1=1";
  const params = [];

  if (idArg) {
    query += " AND id = ?";
    params.push(idArg);
  }
  if (sinceArg) {
    query += " AND date >= ?";
    params.push(sinceArg);
  }

  query += " ORDER BY id DESC";
  if (limitArg) {
    query += " LIMIT ?";
    params.push(parseInt(limitArg, 10));
  }

  const emails = db.prepare(query).all(...params);
  console.log(`[backfill-images] Found ${emails.length} email(s) to scan for local image caching...`);

  let session = null;
  try {
    session = new ApiSession();
    await session.init();
    console.log("[backfill-images] Active ApiSession connected.");
  } catch (err) {
    console.warn(`[backfill-images] Warning: ApiSession offline (${err.message}). Data-URI images are still converted locally; remote images are skipped.`);
  }

  let totalImagesDownloaded = 0;
  let totalErrors = 0;

  for (let i = 0; i < emails.length; i++) {
    const email = emails[i];
    try {
      const count = await downloadImagesForEmail(db, email.id, session);
      totalImagesDownloaded += count;
    } catch (err) {
      totalErrors++;
      console.warn(`  [${i + 1}/${emails.length}] Error caching images for #${email.id} "${(email.subject || "").slice(0, 40)}": ${err.message}`);
    }

    if ((i + 1) % 10 === 0 || i === emails.length - 1) {
      console.log(`\n  Progress: ${i + 1}/${emails.length} emails checked | Downloaded/Cached: ${totalImagesDownloaded}`);
    }
  }

  console.log("\n==========================================");
  console.log(`[backfill-images] Finished scanning ${emails.length} emails.`);
  console.log(`  Downloaded & cached to disk: ${totalImagesDownloaded}`);
  console.log(`  Errors / unreachable:        ${totalErrors}`);
  console.log("==========================================");

  closeDb();
}

main().catch((err) => {
  console.error("[backfill-images] Fatal error:", err);
  process.exit(1);
});
