/**
 * Build contacts.json from all unread-*.json files in data/.
 * Maps email addresses to names, and pre-populates the entities table.
 *
 * Usage: node scripts/pipeline/build-contacts.js
 */
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { getDb, initSchema } from "../../src/db/index.js";
import { config } from "../../src/config.js";
import { paths } from "../../src/paths.js";

const DATA_DIR = paths.data;

function extractAddrPairs(addrStr) {
  if (!addrStr) return [];
  const results = [];
  const arr = Array.isArray(addrStr) ? addrStr : [addrStr];
  for (const a of arr) {
    if (typeof a === "object" && a.address && a.name) {
      results.push({ email: a.address.toLowerCase(), name: a.name });
    }
  }
  // Also parse from string format "Name<email>"
  if (typeof addrStr === "string") {
    const matches = addrStr.matchAll(/([^<,]+)<([^>]+)>/g);
    for (const m of matches) {
      const name = m[1].trim();
      const email = m[2].trim().toLowerCase();
      if (name && email) results.push({ email, name });
    }
  }
  return results;
}

async function main() {
  const db = getDb();
  initSchema(db);

  const files = readdirSync(DATA_DIR).filter(f => f.startsWith("unread-") && f.endsWith(".json")).sort();
  console.log(`Found ${files.length} email data files`);

  const contacts = {};
  let totalEmails = 0;

  for (const f of files) {
    let emails;
    try { emails = JSON.parse(readFileSync(resolve(paths.data, f), "utf-8")); }
    catch { console.error(`  Skipping ${f}: invalid JSON`); continue; }
    totalEmails += emails.length;

    for (const e of emails) {
      const pairs = [
        ...extractAddrPairs(e.from),
        ...extractAddrPairs(e.to),
        ...extractAddrPairs(e.cc),
      ];
      for (const p of pairs) {
        if (!contacts[p.email] || (p.name && p.name.length > (contacts[p.email]?.length || 0))) {
          contacts[p.email] = p.name;
        }
      }
    }
  }

  console.log(`Processed ${totalEmails} emails, found ${Object.keys(contacts).length} unique contacts`);

  // Write contacts.json
  const outPath = paths.contacts;
  writeFileSync(outPath, JSON.stringify(contacts, null, 2), "utf-8");
  console.log(`→ ${outPath}`);

  // Populate entities table with persons
  const insertEntity = db.prepare(`
    INSERT OR IGNORE INTO entities (type, name, email_addr, match_aliases)
    VALUES ('person', ?, ?, ?)
  `);

  // Also scan Obsidian vault for existing person pages
  const personDir = config.has("obsidian") ? config.obsidian.personDir : null;

  const vaultPersons = new Set();
  if (personDir && existsSync(personDir)) {
    for (const f of readdirSync(personDir)) {
      if (f.endsWith(".md")) {
        const name = f.replace(".md", "");
        vaultPersons.add(name);
      }
    }
  }
  console.log(`Found ${vaultPersons.size} existing person pages in vault`);

  let entityCount = 0;
  for (const [email, name] of Object.entries(contacts)) {
    if (!name || name.length < 2) continue;
    const aliases = vaultPersons.has(name) ? name : null;
    insertEntity.run(name, email, aliases);
    entityCount++;
  }
  console.log(`Inserted ${entityCount} person entities`);

  // Also add systems from vault
  const systemDir = config.has("obsidian") ? config.obsidian.systemDir : null;
  const insertSystem = db.prepare(`INSERT OR IGNORE INTO entities (type, name, obsidian_path) VALUES ('system', ?, ?)`);

  if (systemDir && existsSync(systemDir)) {
    let sysCount = 0;
    for (const f of readdirSync(systemDir)) {
      if (!f.endsWith(".md")) continue;
      const name = f.replace(".md", "");
      insertSystem.run(name, join(systemDir, f));
      sysCount++;
    }
    console.log(`Inserted ${sysCount} system entities`);
  }
}

main().catch(e => { console.error("Fatal:", e); process.exit(1); });
