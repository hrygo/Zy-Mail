#!/usr/bin/env node
/**
 * sync-contacts.js — Sync OAB (enterprise address book) to local DB.
 *
 * Pulls all contacts from Coremail OAB via oab:listEx (recursive + paginated),
 * stores them in the oab_contacts table for fast local lookup.
 *
 * Usage:
 *   node sync-contacts.js              # Full sync (all ~19k contacts)
 *   node sync-contacts.js --dry-run    # Preview without writing
 *   node sync-contacts.js --stats      # Show current local stats
 */
import { ApiSession } from "../../src/auth/api-session.js";
import { ensureBackgroundSession } from "../../src/auth/session-maintainer.js";
import Database from "../../src/db/driver.js";
import { createAuxiliaryTables } from "../../src/db/auxiliary-tables.js";
import { normalizeOrgPath } from "../../src/services/contact-directory.js";
import { paths } from "../../src/paths.js";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const PAGE_SIZE = 500;
const PAGE_ATTEMPTS = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 单页请求的有限重试。全量同步要走 ~40 个分页请求，一次网络抖动不该让整轮白跑：
 * 后台每 6 小时才跑一次，失败后要等重试间隔。次数与退避都是固定上界，不会无限拖延。
 */
async function listPage(session, start) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await session.listOABMembers("a", { start, limit: PAGE_SIZE, recursive: true });
    } catch (error) {
      if (attempt >= PAGE_ATTEMPTS) throw error;
      console.log(`[sync] Page start=${start} failed (${attempt}/${PAGE_ATTEMPTS}): ${error instanceof Error ? error.message : String(error)}`);
      await sleep(500 * 2 ** (attempt - 1));
    }
  }
}

export function getDB(dbPath = paths.db) {
  const db = new Database(dbPath, { readonly: false });
  try {
    const mode = db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
    if (String(mode || "").toLowerCase() === "wal") {
      db.pragma("synchronous = NORMAL");
    }
    db.pragma("temp_store = MEMORY");
    db.pragma("cache_size = -16000");
    // The DDL comes from the shared definition so the cache a migration carries
    // across and the cache a later sync writes are the same table, column for
    // column; a second copy here would be a second definition to drift.
    createAuxiliaryTables(db, ["oab_contacts"]);

    // Migration: add dept column if missing (existing tables created before v0.8.0)
    const cols = db.prepare("PRAGMA table_info(oab_contacts)").all().map(c => c.name);
    if (!cols.includes("dept")) {
      db.exec("ALTER TABLE oab_contacts ADD COLUMN dept TEXT DEFAULT ''");
      console.log("[sync] Added 'dept' column to existing oab_contacts table");
    }
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }
  return db;
}

async function fetchAllMembers(session) {
  const all = [];
  const seen = new Set();
  let start = 0;
  let total = Infinity;
  let page = 0;

  while (start < total) {
    const { members, total: t } = await listPage(session, start);
    total = t;
    page++;

    let newCount = 0;
    for (const m of members) {
      const key = m.email.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        all.push(m);
        newCount++;
      }
    }

    console.log(
      `[sync] Page ${page}: ${members.length} fetched, ${newCount} new, ` +
      `cumulative ${all.length}/${total}`
    );

    start += PAGE_SIZE;
    if (members.length === 0) break;
    // Small delay to avoid overwhelming the server
    await sleep(200);
  }

  return { members: all, pages: page };
}

export function upsertContacts(db, contacts) {
  // Persist the full normalized org hierarchy path (from `location`, falling back
  // to `dept`) into `oab_contacts.dept` without altering the 7-column auxiliary schema.
  const stmt = db.prepare(`
    INSERT INTO oab_contacts (email, name, mobile, duty, dept, oab_id, updated_at)
    VALUES (@email, @name, @mobile, @duty, @dept, @id, datetime('now'))
    ON CONFLICT(email) DO UPDATE SET
      name = @name, mobile = @mobile, duty = @duty, dept = @dept, oab_id = @id,
      updated_at = datetime('now')
  `);

  // Bind only the columns the statement declares: node:sqlite rejects leftover
  // keys in the parameter object ("Unknown named parameter 'location'"), and
  // listOABMembers also returns a `location` field — passing member objects
  // straight through failed the entire write after a full 40-page fetch.
  const toRow = (c) => ({
    email: c?.email ?? "",
    name: c?.name ?? "",
    mobile: c?.mobile ?? "",
    duty: c?.duty ?? "",
    dept: normalizeOrgPath(c?.location) || normalizeOrgPath(c?.dept),
    id: c?.id ?? "",
  });

  const tx = db.transaction((rows) => {
    for (const c of rows) stmt.run(toRow(c));
  });
  tx(contacts);
}

function showStats(db) {
  const total = db.prepare("SELECT COUNT(*) AS c FROM oab_contacts").get();
  const lastSync = db
    .prepare("SELECT MAX(updated_at) AS t FROM oab_contacts")
    .get();
  console.log(`OAB contacts in DB: ${total.c}`);
  console.log(`Last sync: ${lastSync.t || "never"}`);
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const statsOnly = args.includes("--stats");

  const db = getDB();

  if (statsOnly) {
    showStats(db);
    db.close();
    return;
  }

  // 后台/自动化会直接跑这个脚本，因此不能让 ApiSession.init() 退化到浏览器登录
  // （会弹窗并等待 2FA 短信，无人值守时就是卡死 + 追加一条登录风控）。
  // 先由会话维护器确认持久化会话仍然可用，再只读加载它；失败就快速退出等下一轮。
  console.log("[sync] Checking session...");
  const health = await ensureBackgroundSession();
  if (!health.ok) {
    throw new Error(`session ${health.status}${health.error ? `: ${health.error}` : ""} — run 'zy-mail login' to refresh it`);
  }
  const session = new ApiSession();
  if (!session.loadPersisted()) throw new Error("validated session was not persisted");

  const startedAt = Date.now();
  console.log("[sync] Fetching OAB directory (this may take ~30 seconds)...");
  const { members: contacts, pages } = await fetchAllMembers(session);
  console.log(`[sync] Total unique contacts: ${contacts.length} (${pages} pages in ${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);

  if (dryRun) {
    console.log("[sync] --dry-run: skipping DB write");
    console.log("[sync] Sample contacts:");
    for (const c of contacts.slice(0, 5)) {
      console.log(`  ${c.name} <${c.email}>`);
    }
    db.close();
    return;
  }

  console.log("[sync] Writing to DB...");
  upsertContacts(db, contacts);
  showStats(db);
  db.close();
  console.log("[sync] Done!");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error("[sync] Error:", e.message);
    process.exit(1);
  });
}
