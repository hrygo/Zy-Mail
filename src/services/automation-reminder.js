/**
 * Capped "external automation" reminder counter.
 *
 * The installer persists a counter under ~/.zymail/data/ and stops displaying
 * the repeated installation prompt after AUTOMATION_REMINDER_LIMIT runs.
 * Diagnostics report the current automation state and actions independently.
 *
 * Single-user local app: an atomic temp-file + rename write is sufficient;
 * no locks or queues.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { paths } from "../paths.js";

export const AUTOMATION_REMINDER_LIMIT = 10;

const EMPTY_STATE = Object.freeze({ count: 0, last_surfaced_at: null, last_silenced_at: null });

function normalizeTimestamp(value) {
  return typeof value === "string" && value ? value : null;
}

/**
 * Read the persisted reminder state. Missing, corrupt, or unreadable files
 * degrade to a fresh counter; this function never throws.
 */
export function readAutomationReminder({ file = paths.automationReminder } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { ...EMPTY_STATE };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...EMPTY_STATE };
  }
  const count = Number.isInteger(parsed.count) && parsed.count >= 0 ? parsed.count : 0;
  return {
    count,
    last_surfaced_at: normalizeTimestamp(parsed.last_surfaced_at),
    last_silenced_at: normalizeTimestamp(parsed.last_silenced_at),
  };
}

/**
 * Record one surfacing of the automation prompt: increment the counter, stamp
 * `last_surfaced_at` while within the cap or `last_silenced_at` beyond it, and
 * persist atomically. FS errors are swallowed; the computed state is always
 * returned so the caller's output stays deterministic.
 */
export function recordAutomationReminder({
  file = paths.automationReminder,
  now = new Date(),
  limit = AUTOMATION_REMINDER_LIMIT,
} = {}) {
  const previous = readAutomationReminder({ file });
  const count = previous.count + 1;
  const show = count <= limit;
  const timestamp = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const next = {
    count,
    last_surfaced_at: show ? timestamp : previous.last_surfaced_at,
    last_silenced_at: show ? previous.last_silenced_at : timestamp,
  };
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tempPath = join(dirname(file), `.${basenameForTemp(file)}.${randomBytes(6).toString("hex")}.tmp`);
    writeFileSync(tempPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    renameSync(tempPath, file);
  } catch {
    // Best-effort persistence: a failed write only loses the counter, never the run.
  }
  return { count, limit, show, suppressed: count > limit };
}

function basenameForTemp(file) {
  const base = file.split(/[\\/]/).pop() || "automation-reminder.json";
  return base.replace(/[^\w.-]/g, "_");
}

/**
 * Remove the persisted counter (used when automation becomes external_ready
 * or disabled). Missing files and FS errors are ignored.
 */
export function clearAutomationReminder({ file = paths.automationReminder } = {}) {
  try {
    unlinkSync(file);
  } catch {
    // ENOENT or an unwritable path: nothing to clear, never throw.
  }
}

/**
 * Apply the capped reminder to an install result.
 *
 * - Reports without an automation enhancement (such as failed installs)
 *   are returned untouched and never touch the file.
 * - `external_ready` / `disabled` automation resets the counter.
 * - `needs_action` automation increments the counter. Within the cap the
 *   report passes through unchanged; beyond the cap a shallow clone drops
 *   every HANDOFF_AUTOMATION_TO_AGENT entry from `next_actions` and carries an
 *   `automation_reminder: { surfaced, limit, suppressed: true }` marker.
 *
 * The input report is never mutated in place.
 */
export function applyAutomationReminder(report, {
  file = paths.automationReminder,
  now = new Date(),
  limit = AUTOMATION_REMINDER_LIMIT,
} = {}) {
  if (!report || typeof report !== "object") return { report, reminder: null };
  // Installer completion details are nested under `completion`.
  const enhancements = Array.isArray(report.enhancements)
    ? report.enhancements
    : Array.isArray(report.completion?.enhancements)
      ? report.completion.enhancements
      : null;
  if (!enhancements) return { report, reminder: null };
  const automation = enhancements.find((item) => item?.id === "automation");
  if (!automation) return { report, reminder: null };
  if (automation.status !== "needs_action") {
    clearAutomationReminder({ file });
    return { report, reminder: null };
  }

  const state = recordAutomationReminder({ file, now, limit });
  if (state.show) {
    return { report, reminder: { surfaced: state.count, limit, suppressed: false } };
  }
  const reminder = { surfaced: state.count, limit, suppressed: true };
  const nextActions = Array.isArray(report.next_actions)
    ? report.next_actions.filter((item) => item?.code !== "HANDOFF_AUTOMATION_TO_AGENT")
    : report.next_actions;
  return {
    report: { ...report, next_actions: nextActions, automation_reminder: reminder },
    reminder,
  };
}
