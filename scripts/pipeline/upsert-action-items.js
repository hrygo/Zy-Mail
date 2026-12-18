#!/usr/bin/env node
/**
 * Upsert action_items from Agent output (data/action-items.json).
 *
 * Input format:
 *   [
 *     {
 *       "message_id": "<CAEwZ...@example.com>",
 *       "items": [
 *         { "description": "...", "deadline": "YYYY-MM-DD", "priority": "high" }
 *       ]
 *     }
 *   ]
 *
 * Behavior:
 *   - Resolves message_id → email_id
 *   - v2 keeps full action/outcome identity; legacy retains its partial prefix index
 *   - Standardizes deadline to YYYY-MM-DD
 *   - Preserves existing status (done/skipped) — only updates deadline for pending items
 *
 * Usage: node upsert-action-items.js
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { getDb, initSchema, closeDb } from "../../src/db/index.js";
import { paths } from "../../src/paths.js";
import { getCstDate } from "../../src/util.js";
import { loadDeclaredAnalysisContext } from '../../src/services/pipeline-artifacts.js';
import { buildActionItems } from '../../src/artifacts/builders.js';
import { upsertDailyAdmittedActions } from '../../src/services/action-item-service.js';

const DATA = paths.data;
const INPUT = paths.actionItems;

function main() {
  if (!existsSync(INPUT)) {
    console.log("No action-items.json, skipping.");
    return;
  }

  let items;
  try {
    items = JSON.parse(readFileSync(INPUT, "utf-8"));
  } catch (e) {
    console.error(`Invalid action-items.json: ${e.message.slice(0, 100)}`);
    process.exitCode = 1;
    return;
  }
  if (!Array.isArray(items)) {
    console.error("Invalid action-items.json: expected an array");
    process.exitCode = 1;
    return;
  }
  if (items.length === 0) {
    console.log("Empty action-items.json, skipping.");
    return;
  }
  const malformed = items.filter((entry) => !entry?.message_id || !Array.isArray(entry.items));
  if (malformed.length > 0) {
    console.error(`Invalid action-items.json: ${malformed.length} malformed entr${malformed.length === 1 ? "y" : "ies"}`);
    process.exitCode = 1;
    return;
  }

  const db = getDb();
  initSchema(db);
  const briefing=existsSync(paths.agentBrief)?JSON.parse(readFileSync(paths.agentBrief,'utf8')):null;
  const analysis=existsSync(paths.agentAnalysis)?JSON.parse(readFileSync(paths.agentAnalysis,'utf8')):null;
  const v2=briefing?.analysis_contract==='agent-analysis-v2'||analysis?.schema_version===2;
  if(v2){
    const options=loadDeclaredAnalysisContext({analysis,briefing,runId:briefing.run_id});
    if(JSON.stringify(items)!==JSON.stringify(buildActionItems({briefing,analysis,...options})))throw new Error('Action artifact does not match admitted proposals');
    const inserted = upsertDailyAdmittedActions(db, items);
    closeDb();
    console.log(`Action items: ${inserted} upserted`);
    return;
  }

  const lookupEmail = db.prepare("SELECT id FROM emails WHERE message_id = ? LIMIT 1");
  const upsert = db.prepare(`
    INSERT INTO action_items (email_id, description, deadline, priority, status)
    VALUES (?, ?, ?, ?, 'pending')
    ON CONFLICT(email_id, substr(description, 1, 100)) WHERE admission_key IS NULL DO UPDATE SET
      deadline = CASE
        WHEN action_items.status = 'pending' THEN excluded.deadline
        ELSE action_items.deadline
      END,
      priority = excluded.priority,
      updated_at = datetime('now')
  `);

  let inserted = 0, skipped = 0, failed = 0;

  db.transaction(() => {
    for (const entry of items) {
      const email = lookupEmail.get(entry.message_id);
      if (!email) {
        skipped++;
        continue;
      }

      for (const item of entry.items || []) {
        if (!item.description) continue;

        // Normalize deadline to YYYY-MM-DD (CST-aware, since deadlines are local dates)
        let deadline = null;
        if (item.deadline) {
          if (/^\d{4}-\d{2}-\d{2}/.test(item.deadline)) {
            // Already in standard format — use as-is
            deadline = item.deadline.slice(0, 10);
          } else {
            const d = new Date(item.deadline);
            if (!isNaN(d.getTime())) {
              // Convert to CST local date (UTC+8) to match user perception
              deadline = getCstDate(d).toISOString().slice(0, 10);
            }
          }
        }

        try {
          const pri = item.priority === 'high' ? 'high' : 'normal';
          const result=upsert.run(email.id,item.description.trim(),deadline,pri);
          inserted+=result.changes;
        } catch (e) {
          failed++;
          console.error(`  Upsert failed: ${e.message.slice(0, 100)}`);
        }
      }
    }
  })();

  closeDb();
  console.log(`Action items: ${inserted} upserted, ${skipped} emails not found${failed ? `, ${failed} failed` : ""}`);
  if (failed > 0) process.exitCode = 1;
}

main();
