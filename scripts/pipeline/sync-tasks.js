#!/usr/bin/env node
/**
 * Sync action_items to Feishu Tasks — precise, user-identity, no noise.
 *
 * Core principle: only create a Feishu task when ALL three conditions met:
 *   1. Has a concrete deadline (not vague, not missing)
 *   2. High priority OR deadline is imminent (within 3 days)
 *   3. Description contains actionable verb (需要/提交/完成/审批/确认/回复/填写...)
 *
 * Non-actionable items (FYI, reference, "了解", "关注") are NEVER synced.
 * Items without deadlines stay in DB/Obsidian only.
 *
 * Usage:
 *   node sync-tasks.js              # sync filtered items
 *   node sync-tasks.js --dry-run    # preview what would be created
 *   node sync-tasks.js --force      # ignore filters, sync all pending with deadline
 */
import { getDb, initSchema, closeDb } from "../../src/db/index.js";
import { execLarkCli } from "../../src/constants.js";
import { config } from "../../src/config.js";
import { paths } from "../../src/paths.js";
import { cstDateStr } from "../../src/util.js";
import { completeActionItem } from "../../src/services/action-item-service.js";

const DRY_RUN = process.argv.includes("--dry-run");
const FORCE = process.argv.includes("--force");

if (!config.has("feishu")) {
  console.log("[sync-tasks] Feishu not configured — skipping task sync.");
  process.exit(0);
}

// ═══════════════════════════════════════════════════
// Precision filter: is this item genuinely actionable?
// ═══════════════════════════════════════════════════

const ACTIONABLE_VERBS = /需要|提交|完成|审批|确认|回复|填写|报送|反馈|整改|修复|部署|上线|提供|整理|归档|安排|协调|推动|落实|组织|参加|出席|汇报/;
const FYI_PATTERNS = /仅供|参考|知悉|周知|FYI|分享|转发|通知|公告|通报|已处理|已解决|已完结|无需/;

function isActionable(description) {
  if (!description || description.length < 4) return false;
  if (FYI_PATTERNS.test(description)) return false;
  if (!ACTIONABLE_VERBS.test(description)) return false;
  return true;
}

function isImminent(deadline) {
  if (!deadline) return false;
  const dl = new Date(deadline + "T23:59:59+08:00");
  if (isNaN(dl.getTime())) return false;
  const now = new Date();
  const diff = (dl - now) / 86400000;
  return diff <= 3; // within 3 days
}

function classifyPrecision(item) {
  // Must have a real deadline
  if (!item.deadline || !/^\d{4}-\d{2}-\d{2}$/.test(item.deadline)) {
    return { pass: false, reason: "no-deadline" };
  }

  // Must be actionable content
  if (!isActionable(item.description)) {
    return { pass: false, reason: "not-actionable" };
  }

  // Must be high priority OR imminent
  const highPri = item.priority === "high";
  const imminent = isImminent(item.deadline);

  if (highPri && imminent) return { pass: true, reason: "urgent" };
  if (highPri) return { pass: true, reason: "high-priority" };
  if (imminent) return { pass: true, reason: "imminent" };

  return { pass: false, reason: "low-relevance" };
}

// ═══════════════════════════════════════════════════
// Feishu task operations
// ═══════════════════════════════════════════════════

// Current user's open_id — required as --assignee so created tasks land in
// "my tasks" (otherwise +get-my-tasks can never see them and reverse-sync is
// a no-op). Never hardcode; resolve from lark-cli auth at runtime.
function getMyOpenId() {
  try {
    const out = execLarkCli(["auth", "status"], { timeout: 10000 });
    return JSON.parse(out).identities?.user?.openId || "";
  } catch {
    return "";
  }
}

// Create a task; returns the new task guid (or null). The caller must pass
// --assignee so the task is owned by the user and visible to reverse-sync.
function createTask(args) {
  try {
    const out = execLarkCli([
      "task", "+create",
      "--as", "user",
      ...args,
    ], { timeout: 15000 });
    return JSON.parse(out).data?.guid || null;
  } catch (e) {
    console.error(`  lark-cli failed: ${(e.stderr || e.message || "").slice(0, 200)}`);
    return null;
  }
}

function getCompletedFeishuTasks() {
  try {
    const out = execLarkCli([
      "task", "+get-my-tasks",
      "--as", "user",
      "--complete",
      "--created_at", "-30d",
      "--page-all",
      "--format", "json",
    ], { timeout: 30000 });
    const res = JSON.parse(out);
    if (res.ok && res.data && Array.isArray(res.data.items)) {
      return res.data.items;
    }
    return [];
  } catch (e) {
    console.error(`  Failed to fetch completed tasks from Feishu: ${e.message}`);
    return null;
  }
}

function syncCompletedTasks(db) {
  console.log("Syncing completed tasks from Feishu to DB...");
  // Only reconcile history — never items created today. A recurring todo that
  // re-mentions the same description (e.g. "提交安全周报") would otherwise match
  // last week's completed Feishu task and silently close this week's new one.
  const cstToday = cstDateStr();

  const pendingItems = db.prepare(`
    SELECT id, description, feishu_task_id, version FROM action_items
    WHERE status = 'pending' AND date(created_at, '+8 hours') < ?
  `).all(cstToday);

  if (!config.feishu.taskCreationEnabled && (pendingItems.length === 0 || !pendingItems.some(pi => pi.feishu_task_id))) {
    console.log("  Feishu task creation is disabled and no historical items require reconciliation; skipping remote Feishu task read.");
    return;
  }

  const completedTasks = getCompletedFeishuTasks();
  if (completedTasks === null) throw new Error("completed task read failed");
  if (completedTasks.length === 0) {
    console.log("  No completed tasks found in Feishu.");
    return;
  }
  if (pendingItems.length === 0) return;

  let updated = 0;

  db.transaction(() => {
    for (const pi of pendingItems) {
      // Prefer exact guid match (reliable); fall back to summary for legacy
      // items pushed before feishu_task_id was tracked.
      let matched = null;
      if (pi.feishu_task_id) {
        matched = completedTasks.find(t => t.guid === pi.feishu_task_id);
      }
      if (!matched) {
        const targetSummary = pi.description.trim().slice(0, 100);
        const targetPrefix = targetSummary.slice(0, 30);
        matched = completedTasks.find(t => t.summary && t.summary.trim() === targetSummary)
          || completedTasks.find(t => t.summary && t.summary.trim().slice(0, 30) === targetPrefix);
      }
      if (matched) {
        try {
          completeActionItem(db, pi.id, { version: pi.version, syncLinkedTask: false, actor: "sync-tasks" });
          console.log(`  ✓ Completed in Feishu: "${pi.description.slice(0, 50)}" -> marked as done in DB.`);
          updated++;
        } catch (error) {
          console.error(`  ⚠ Skipped "${pi.description.slice(0, 50)}": ${error.message}`);
        }
      }
    }
  })();

  console.log(`  Done: ${updated} items synced from Feishu to DB as completed.`);
}

// ═══════════════════════════════════════════════════
// Main
// ═══════════════════════════════════════════════════

async function main() {
  const db = getDb();
  initSchema(db);
  let hadFailure = false;

  if (!DRY_RUN) {
    try {
      syncCompletedTasks(db);
    } catch (e) {
      console.error(`[sync-tasks] Failed to sync completed tasks from Feishu: ${e.message}`);
      hadFailure = true;
    }
  }

  // Do not create new remote tasks while the completed-task read is unknown.
  // Continuing here could duplicate an existing task that the failed read
  // would otherwise have reconciled.
  if (hadFailure) {
    closeDb();
    process.exitCode = 1;
    return;
  }

  // Existing Feishu tasks still reconcile completion state above. Creating
  // new tasks is a separate opt-in so configuring Feishu alone stays quiet.
  if (!config.feishu.taskCreationEnabled && !DRY_RUN) {
    console.log("[sync-tasks] New Feishu task creation is disabled by config; completion sync remains enabled.");
    closeDb();
    return;
  }
  if (!config.feishu.taskCreationEnabled && DRY_RUN) {
    console.log("[sync-tasks] Task creation is disabled; showing a dry-run preview only.");
  }

  // All pending items with deadlines that haven't been pushed yet.
  // feishu_task_id IS NULL is the authoritative "not yet synced" filter — it
  // supersedes the old searchTasks dedup, which broke when a task was renamed
  // in Feishu (a renamed task wouldn't match and a duplicate was created).
  const allItems = db.prepare(`
    SELECT ai.id, ai.description, ai.deadline, ai.priority,
           e.subject, e.from_addr, e.date
    FROM action_items ai
    JOIN emails e ON e.id = ai.email_id
    WHERE ai.status = 'pending'
      AND ai.deadline IS NOT NULL
      AND ai.feishu_task_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM workspace_operations delivery,
          json_each(delivery.request_json, '$.task_admissions') admission
        WHERE delivery.kind = 'delivery' AND delivery.action = 'daily-workflow:plan'
          AND admission.value = ai.admission_key
      )
    ORDER BY ai.deadline ASC, ai.priority DESC
  `).all();

  if (allItems.length === 0) {
    console.log("No pending action items with deadlines.");
    closeDb();
    if (hadFailure) process.exitCode = 1;
    return;
  }

  // Precision filter
  const toSync = [];
  const filtered = [];
  for (const item of allItems) {
    if (FORCE) {
      toSync.push({ ...item, reason: "force" });
    } else {
      const verdict = classifyPrecision(item);
      if (verdict.pass) {
        toSync.push({ ...item, reason: verdict.reason });
      } else {
        filtered.push({ item, reason: verdict.reason });
      }
    }
  }

  console.log(`Total pending with deadline: ${allItems.length}`);
  console.log(`  Precision filter: ${toSync.length} pass, ${filtered.length} skipped`);
  for (const f of filtered.slice(0, 5)) {
    console.log(`    [${f.reason}] ${f.item.description.slice(0, 50)}`);
  }
  if (filtered.length > 5) console.log(`    ... and ${filtered.length - 5} more`);

  if (toSync.length === 0) {
    console.log("\nNo items pass precision filter. Use --force to override.");
    closeDb();
    if (hadFailure) process.exitCode = 1;
    return;
  }

  console.log(`\nSyncing ${toSync.length} items${DRY_RUN ? " (DRY RUN)" : ""}`);

  // Resolve assignee once: created tasks must be assigned to the user or
  // +get-my-tasks (reverse sync) can never see them.
  const openId = getMyOpenId();
  if (!openId && !DRY_RUN) {
    console.error("  Warning: could not resolve user open_id — tasks will be created unassigned and reverse-sync won't find them.");
  }

  const markSynced = db.prepare(
    "UPDATE action_items SET obsidian_task = 1, feishu_task_id = ? WHERE id = ?"
  );
  let created = 0, failed = 0;

  for (const item of toSync) {
    const summary = item.description.slice(0, 100);
    const desc = `📧 ${item.subject?.slice(0, 60) || ""}\n👤 ${item.from_addr || ""}\n📅 截止: ${item.deadline} | 邮件: ${item.date?.slice(0, 10) || ""}`;

    if (DRY_RUN) {
      console.log(`  [DRY] [${item.reason}] "${summary.slice(0, 50)}" due=${item.deadline}`);
      created++;
      continue;
    }

    const createArgs = ["--summary", summary, "--description", desc, "--due", item.deadline];
    if (openId) createArgs.push("--assignee", openId);
    const guid = createTask(createArgs);
    if (guid) {
      markSynced.run(guid, item.id);
      console.log(`  ✓ [${item.reason}] "${summary.slice(0, 50)}" due=${item.deadline}`);
      created++;
    } else {
      failed++;
    }
  }

  closeDb();
  console.log(`\nDone: ${created} created, ${failed} failed`);
  if (hadFailure || failed > 0) process.exitCode = 1;
}

main().catch(e => { console.error("Fatal:", e); process.exit(1); });
