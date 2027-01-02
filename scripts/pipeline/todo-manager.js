#!/usr/bin/env node
/**
 * CLI Todo Manager — manage action items directly from terminal.
 *
 * Usage:
 *   node scripts/pipeline/todo-manager.js list
 *   node scripts/pipeline/todo-manager.js unclosed [--replied-only]
 *   node scripts/pipeline/todo-manager.js done <id> [--outcome <text>]
 *   node scripts/pipeline/todo-manager.js skip <id>
 *   node scripts/pipeline/todo-manager.js close-replied <emailId> --done|--skip [--outcome <text>]
 *   node scripts/pipeline/todo-manager.js clear
 */
import { getDb, initSchema, closeDb } from "../../src/db/index.js";
import { openReadOnlyDb } from "../../src/db/read-only.js";
import { isAgentHandoffCaller } from "../../src/domain/agent-handoff/cli-command-policy.js";
import { assertEmailNotSpam, nonSpamEmailSqlPredicate } from "../../src/services/agent-spam-guard.js";
import { recordAgentRunArtifact } from "../../src/services/agent-artifact-recorder.js";
import { execLarkCli } from "../../src/constants.js";
import { config } from "../../src/config.js";
import { paths } from "../../src/paths.js";
import { getCstDate } from "../../src/util.js";
import { completeActionItem, listActionItems, readActionItem, updateActionItem } from "../../src/services/action-item-service.js";
import { ACTION_ITEM_SORT } from "../../src/services/action-item-order.js";
import { createAgentResult, errorAgentResult, writeAgentResult } from "../../src/cli/agent-result.js";
import { ArgumentError, parseStrictArgs } from "../../src/operations/args.js";

const argv = process.argv.slice(2);
const cmd = argv[0] || "list";
const args = argv.slice(1);
// bin/zy-mail.js drops the flag and exports ZYMAIL_AGENT_JSON instead, so an
// Agent call has to read the env var or it would print human text into a pipe.
const AGENT_JSON = argv.includes("--agent-json") || process.env.ZYMAIL_AGENT_JSON === "1";
const DEFAULT_OUTCOME = "完成（未记录结果）";

function recordTodoArtifactsIfChanged(writableDb, todoIds) {
  recordAgentRunArtifact(writableDb, { kind: "todo", ids: todoIds });
}

const C = {
  bold: (s) => `\x1b[1m${s}\x1b[22m`,
  dim: (s) => `\x1b[2m${s}\x1b[22m`,
  cyan: (s) => `\x1b[36m${s}\x1b[39m`,
  green: (s) => `\x1b[32m${s}\x1b[39m`,
  yellow: (s) => `\x1b[33m${s}\x1b[39m`,
  red: (s) => `\x1b[31m${s}\x1b[39m`,
  gray: (s) => `\x1b[90m${s}\x1b[39m`,
};

function main() {
  if (AGENT_JSON) return runAgent();
  if (!["list", "unclosed", "done", "complete", "skip", "close-replied", "clear"].includes(cmd)) {
    console.error(C.red(`Unknown todo command: ${cmd}`));
    process.exit(1);
  }
  const readOnly = cmd === "list" || cmd === "unclosed";
  const db = readOnly ? openReadOnlyDb(paths.db) : getDb();
  if (!readOnly) initSchema(db);

  try {
    switch (cmd) {
      case "list":
        listTodos(db);
        break;
      case "unclosed":
        listUnclosed(db, args);
        break;
      case "done":
      case "complete":
        markTodo(db, args, "done");
        break;
      case "skip":
        markTodo(db, args, "skipped");
        break;
      case "close-replied":
        closeReplied(db, args);
        break;
      case "clear":
        clearExpiredTodos(db);
        break;
    }
  } finally {
    if (readOnly) db.close();
    else closeDb();
  }
}

function runAgent() {
  if (!["list", "unclosed", "done", "complete", "skip", "close-replied", "clear"].includes(cmd)) {
    return agentJson(null, null);
  }
  let parsed;
  try {
    if (cmd === "close-replied") {
      const seen = new Set();
      for (const arg of args) {
        const flag = arg.split("=", 1)[0];
        if (flag !== "--done" && flag !== "--skip") continue;
        if (seen.has(flag)) throw new ArgumentError(`${flag} was provided more than once`, { path: flag });
        seen.add(flag);
      }
    }
    parsed = parseStrictArgs(args.filter((arg) => arg !== "--agent-json"), {
      options: cmd === "list"
        ? {
          "--status": { type: "enum", values: ["pending", "done", "skipped", "all"], default: "pending" },
          "--priority": { type: "enum", values: ["high", "normal", "all"], default: "all" },
        }
        : cmd === "unclosed" ? { "--replied-only": { type: "boolean" } }
          : cmd === "close-replied" ? { "--done": { type: "boolean" }, "--skip": { type: "boolean" }, "--outcome": { type: "string" } }
            : ["skip", "clear"].includes(cmd) ? {} : { "--outcome": { type: "string" } },
      positionals: ["list", "unclosed", "clear"].includes(cmd) ? [] : [{ name: "id", type: "integer", min: 1, required: true }],
    });
    if (cmd === "close-replied" && (Number(parsed.provided.has("--done")) + Number(parsed.provided.has("--skip")) !== 1
      || !(parsed.values["--done"] || parsed.values["--skip"]))) {
      throw new ArgumentError("close-replied requires exactly one of --done or --skip");
    }
    if (cmd === "close-replied" && parsed.values["--skip"] && parsed.provided.has("--outcome")) {
      throw new ArgumentError("close-replied --outcome can only be used with --done");
    }
  } catch (error) {
    writeAgentResult(errorAgentResult({ command: "todo", error }), { exitCode: 1 });
    return;
  }

  let db = null;
  try {
    // A read-only preflight refuses missing or outdated databases; Agent calls
    // never create a mailbox or migrate it as an incidental side effect.
    db = openReadOnlyDb(paths.db);
    agentJson(db, parsed);
  } catch (error) {
    writeAgentResult(errorAgentResult({ command: "todo", error }), { exitCode: 1 });
  } finally {
    db?.close();
  }
}

/**
 * One row shape for `todo`, matching `query actions` field for field so a
 * caller can concatenate or compare the two lists without renaming anything.
 */
function todoItem(row) {
  return {
    action_id: row.id,
    email_id: row.email_id,
    description: row.description,
    deadline: row.deadline ?? null,
    priority: row.priority,
    status: row.status,
    outcome: row.outcome ?? null,
    planned_for: row.planned_for ?? null,
    feishu_task_id: row.feishu_task_id ?? null,
    version: row.version,
    subject: row.subject ?? null,
    from_addr: row.from_addr ?? null,
    from_name: row.from_name ?? null,
    level: row.level ?? null,
    date: row.date ?? null,
  };
}

/**
 * Agent-mode output for `todo`.
 *
 * Each supported operation returns a machine-readable result; unknown
 * subcommands fail rather than looking like an empty successful result.
 */
function agentJson(db, parsed) {
  const finish = (result, exitCode = 0) => {
    writeAgentResult(result, { exitCode });
    process.exitCode = exitCode;
  };

  if (cmd === "list") {
    const rows = listActionItems(db, {
      status: parsed.values["--status"],
      priority: parsed.values["--priority"],
    });
    finish(createAgentResult({
      command: "todo",
      code: "TODO_LIST_READY",
      message: `${rows.length} action item(s)`,
      data: { items: rows.map(todoItem), count: rows.length, sort: ACTION_ITEM_SORT },
      sideEffects: { localRead: true },
      retryable: false,
    }));
    return;
  }

  if (cmd === "unclosed") {
    const repliedOnly = parsed.values["--replied-only"];
    const rows = listActionItems(db, unclosedFilters(repliedOnly));
    finish(createAgentResult({
      command: "todo",
      code: "TODO_UNCLOSED_READY",
      message: `${rows.length} unclosed action item(s)`,
      data: { items: rows.map(todoItem), count: rows.length, replied_only: repliedOnly, sort: ACTION_ITEM_SORT },
      sideEffects: { localRead: true },
      retryable: false,
    }));
    return;
  }

  if (cmd === "close-replied" || cmd === "clear") {
    const emailId = parsed.positionals.id;
    const status = cmd === "clear" || parsed.values["--skip"] ? "skipped" : "done";
    const cutoff = cmd === "clear" ? getCstDate(Date.now() - 7 * 86400000).toISOString().slice(0, 10) : null;
    let writeStarted = false;
    try {
      let selected = selectBulkTodoItems(db, { emailId, cutoff });
      if (selected.length) {
        // Opening a writable SQLite connection can itself change journal state.
        // Treat all subsequent errors as potentially having written.
        writeStarted = true;
        const writable = getDb();
        try {
          selected = writable.transaction(() => {
            const current = selectBulkTodoItems(writable, { emailId, cutoff });
            const updatedRows = current.map((item) => {
              const updated = status === "done"
                ? completeActionItem(writable, item.id, { version: item.version, outcome: parsed.values["--outcome"] ?? null, syncLinkedTask: false, actor: "todo-close-replied" }).actionItem
                : updateActionItem(writable, item.id, { status, version: item.version, actor: cmd === "clear" ? "todo-clear" : "todo-close-replied" });
              return updated;
            });
            recordTodoArtifactsIfChanged(writable, updatedRows.map((row) => row.id));
            return updatedRows;
          })();
        } finally {
          closeDb();
        }
      }
      const linked = selected.filter((item) => item.feishu_task_id).map((item) => item.id);
      finish(createAgentResult({
        command: "todo", code: cmd === "clear" ? "TODO_CLEAR_READY" : "TODO_CLOSE_REPLIED_READY",
        message: `${selected.length} action item(s) marked ${status}`,
        data: { ...(cmd === "clear" ? { cutoff } : { email_id: emailId }), status,
          count: selected.length, action_ids: selected.map((item) => item.id), feishu_not_synced_action_ids: linked },
        warnings: linked.length ? ["关联飞书任务未同步，请单独核实处理。"] : [],
        sideEffects: { localRead: true, localWrite: writeStarted }, retryable: false,
      }));
    } catch (error) {
      finish(errorAgentResult({ command: "todo", error: { message: error?.message, code: error?.code, retryable: false },
        sideEffects: { localRead: true, localWrite: writeStarted } }), 1);
    }
    return;
  }

  if (cmd === "done" || cmd === "complete" || cmd === "skip") {
    const id = parsed.positionals.id;
    let item;
    try {
      item = readActionItem(db, id);
    } catch (error) {
      finish(errorAgentResult({
        command: "todo",
        error,
        sideEffects: { localRead: true },
      }), 1);
      return;
    }
    if (!item) {
      finish(errorAgentResult({
        command: "todo",
        error: Object.assign(new Error(`action item ${id} not found`), { code: "NOT_FOUND" }),
        sideEffects: { localRead: true },
      }), 1);
      return;
    }
    let remoteWrite = false;
    let localWrite = false;
    try {
      const agentHandoffCaller = isAgentHandoffCaller();
      const feishuConfigured = !agentHandoffCaller && config.has("feishu");
      const completeLinkedTask = (guid) => {
        if (agentHandoffCaller) return false;
        if (guid && feishuConfigured) remoteWrite = true;
        return completeFeishuTask(guid);
      };
      const outcome = cmd === "skip" ? null : parsed.values["--outcome"] ?? DEFAULT_OUTCOME;
      let result;
      const targetStatus = cmd === "skip" ? "skipped" : "done";
      if (item.status === targetStatus) {
        result = { actionItem: item, feishu: item.feishu_task_id ? "not_attempted" : "not_linked" };
      } else {
        const writable = getDb();
        try {
          if (cmd === "skip") {
            const actionItem = updateActionItem(writable, item.id, { status: "skipped", version: item.version, actor: "todo-cli" });
            localWrite = item.status !== actionItem.status;
            if (localWrite) recordTodoArtifactsIfChanged(writable, [actionItem.id]);
            const synced = actionItem.feishu_task_id && feishuConfigured
              ? completeLinkedTask(actionItem.feishu_task_id)
              : null;
            result = {
              actionItem,
              feishu: !actionItem.feishu_task_id ? "not_linked" : !feishuConfigured ? "not_attempted" : synced ? "completed" : "failed",
              warning: actionItem.feishu_task_id && (!feishuConfigured || synced === false)
                ? "本地已跳过，但飞书未同步；请手动核实并处理关联 Feishu 任务。" : null,
            };
          } else {
            result = completeActionItem(writable, item.id, {
              version: item.version,
              outcome,
              actor: "todo-cli",
              completeLinkedTask,
              syncLinkedTask: feishuConfigured,
            });
            if (result.feishu === "not_attempted" && item.feishu_task_id && !feishuConfigured) {
              result.warning = "本地已完成，但未配置飞书；请手动核实并处理关联 Feishu 任务。";
            }
            localWrite = item.status !== result.actionItem.status;
            if (localWrite) recordTodoArtifactsIfChanged(writable, [result.actionItem.id]);
          }
        } finally {
          closeDb();
        }
      }
      finish(createAgentResult({
        command: "todo",
        code: cmd === "skip" ? "TODO_SKIPPED" : "TODO_DONE",
        message: `Action item ${item.id} marked ${cmd === "skip" ? "skipped" : "done"}`,
        data: { item: todoItem(result.actionItem), feishu: result.feishu ?? "not_attempted" },
        warnings: result.warning ? [result.warning] : [],
        sideEffects: { localRead: true, localWrite, remoteWrite },
        retryable: false,
      }));
    } catch (error) {
      finish(errorAgentResult({
        command: "todo",
        error,
        sideEffects: { localRead: true, localWrite, remoteWrite },
      }), 1);
    }
    return;
  }

  finish(errorAgentResult({
    command: "todo",
    error: Object.assign(new Error(`Unknown todo command: ${cmd}`), { code: "UNKNOWN_SUBCOMMAND" }),
    sideEffects: {},
  }), 1);
}

function selectBulkTodoItems(db, { emailId, cutoff }) {
  if (cutoff !== null) {
    if (isAgentHandoffCaller()) {
      return db.prepare(`
        SELECT ai.id, ai.version, ai.feishu_task_id
        FROM action_items ai
        JOIN emails e ON e.id = ai.email_id
        WHERE ai.status = 'pending'
          AND ai.deadline IS NOT NULL
          AND ai.deadline < ?
          AND ${nonSpamEmailSqlPredicate("e")}
        ORDER BY ai.id
      `).all(cutoff);
    }
    return db.prepare("SELECT id, version, feishu_task_id FROM action_items WHERE status = 'pending' AND deadline IS NOT NULL AND deadline < ? ORDER BY id").all(cutoff);
  }
  const source = db.prepare("SELECT id FROM emails WHERE id = ?").get(emailId);
  if (!source) throw Object.assign(new Error(`Email ${emailId} not found`), { code: "NOT_FOUND" });
  if (isAgentHandoffCaller()) {
    assertEmailNotSpam(db, emailId);
  }
  const replied = db.prepare(`SELECT 1 FROM email_triage et JOIN emails src ON src.id = et.email_id
    WHERE et.email_id = ? AND et.state = 'handled' AND src.direction = 'inbound'
      AND EXISTS (SELECT 1 FROM emails sent WHERE sent.thread_id = src.thread_id
        AND sent.direction = 'outbound' AND sent.thread_id IS NOT NULL)`).get(emailId);
  if (!replied) throw Object.assign(new Error(`Email ${emailId} is not an answered handled source`), { code: "SOURCE_NOT_REPLIED" });
  return db.prepare("SELECT id, version, feishu_task_id FROM action_items WHERE email_id = ? AND status = 'pending' ORDER BY id").all(emailId);
}

function listTodos(db) {
  const spamClause = isAgentHandoffCaller() ? ` AND ${nonSpamEmailSqlPredicate("e")}` : "";
  const rows = db.prepare(`
    SELECT ai.id, ai.description, ai.deadline, ai.priority, ai.status,
           e.subject, e.date
    FROM action_items ai
    JOIN emails e ON e.id = ai.email_id
    WHERE ai.status = 'pending'${spamClause}
    ORDER BY ai.deadline ASC, ai.priority DESC
  `).all();

  if (rows.length === 0) {
    console.log(C.green("✔ No pending action items found. All clear!"));
    return;
  }

  console.log(C.bold(`\nPending Action Items (${rows.length}):`));
  console.log(C.gray("━".repeat(80)));

  for (const r of rows) {
    const idStr = C.cyan(`[ID: ${r.id}]`);
    const priIcon = r.priority === "high" ? C.red("🔴 [高]") : C.yellow("🟡 [普]");
    const dateStr = r.deadline ? C.yellow(r.deadline) : C.dim("无截止日期");
    console.log(`${idStr} ${priIcon} 截止: ${dateStr}`);
    console.log(`  ${C.bold(r.description)}`);
    console.log(`  ${C.dim(`📧 来源: ${r.subject.slice(0, 50)}`)}`);
    console.log(C.gray("─".repeat(80)));
  }
}

/**
 * List the unclosed loop: pending actions whose source mail was already
 * handled AND has a locally observed outbound reply in the same thread.
 *
 * This is a read-only review list. Closing anything still requires an
 * explicit `todo done/skip <id>` or `todo close-replied <emailId>`,
 * because "replied" never proves the underlying work finished.
 */
function unclosedFilters(repliedOnly) {
  return {
    status: "pending",
    ...(repliedOnly ? {} : { sourceTriage: "handled" }),
    ...(repliedOnly ? { repliedOnly: true } : {}),
  };
}

function listUnclosed(db, args) {
  const repliedOnly = args.includes("--replied-only");
  const items = listActionItems(db, unclosedFilters(repliedOnly));
  const title = repliedOnly
    ? "Replied But Still Open (pending actions on answered mail)"
    : "Handled Sources With Pending Actions (use --replied-only for answered mail)";
  if (items.length === 0) {
    console.log(C.green("✔ No unclosed action items found. All clear!"));
    return;
  }
  console.log(C.bold(`\n${title} (${items.length}):`));
  console.log(C.gray("━".repeat(80)));
  for (const r of items) {
    const idStr = C.cyan(`[ID: ${r.id}]`);
    const priIcon = r.priority === "high" ? C.red("🔴 [高]") : C.yellow("🟡 [普]");
    const dateStr = r.deadline ? C.yellow(r.deadline) : C.dim("无截止日期");
    console.log(`${idStr} ${priIcon} 截止: ${dateStr}`);
    console.log(`  ${C.bold(r.description)}`);
    console.log(`  ${C.dim(`📧 来源: ${(r.subject || "").slice(0, 50)} (email ${r.email_id})`)}`);
    console.log(C.gray("─".repeat(80)));
  }
}

/**
 * Explicitly close every pending action of one answered source mail.
 *
 * The caller must name both the source email id and the terminal state.
 * There is intentionally no "close everything unclosed" mode: each source
 * still needs a human decision that its leftover work is done or skipped.
 */
function closeReplied(db, args) {
  let parsed;
  try {
    parsed = parseStrictArgs(args, {
      options: { "--done": { type: "boolean" }, "--skip": { type: "boolean" }, "--outcome": { type: "string" } },
      positionals: [{ name: "emailId", type: "integer", min: 1, required: true }],
    });
  } catch (error) {
    if (error?.path === "emailId") {
      console.error(C.red("Error: close-replied requires a source email id, e.g. todo close-replied 7608 --done"));
    } else {
      console.error(C.red(`Error: ${error.message}`));
    }
    process.exit(1);
  }
  const emailId = parsed.positionals.emailId;
  const wantsDone = Boolean(parsed.values["--done"]);
  const wantsSkip = Boolean(parsed.values["--skip"]);
  if (wantsDone === wantsSkip) {
    console.error(C.red("Error: close-replied requires exactly one of --done or --skip"));
    process.exit(1);
  }
  if (wantsSkip && parsed.provided.has("--outcome")) {
    console.error(C.red("Error: close-replied --outcome can only be used with --done"));
    process.exit(1);
  }
  const outcome = wantsDone ? (parsed.values["--outcome"] ?? null) : null;
  const status = wantsDone ? "done" : "skipped";
  const source = db.prepare("SELECT id, subject FROM emails WHERE id = ?").get(emailId);
  if (!source) {
    console.error(C.red(`Error: Email ${emailId} not found.`));
    process.exit(1);
  }
  if (isAgentHandoffCaller()) {
    try {
      assertEmailNotSpam(db, emailId);
    } catch (error) {
      console.error(C.red(`Error: [${error.code}] ${error.message}`));
      process.exit(1);
    }
  }
  const replied = db.prepare(`
    SELECT 1
      FROM email_triage et
      JOIN emails src ON src.id = et.email_id
     WHERE et.email_id = ? AND et.state = 'handled' AND src.direction = 'inbound'
       AND EXISTS (
         SELECT 1 FROM emails sent
          WHERE sent.thread_id = src.thread_id
            AND sent.direction = 'outbound'
            AND sent.thread_id IS NOT NULL
       )
  `).get(emailId);
  if (!replied) {
    console.error(C.red(`Error: Email ${emailId} is not an answered handled source; refusing to batch-close its actions.`));
    process.exit(1);
  }
  const pending = db.prepare("SELECT id, description, version FROM action_items WHERE email_id = ? AND status = 'pending' ORDER BY id").all(emailId);
  if (pending.length === 0) {
    console.log(C.green(`✔ Email ${emailId} has no pending actions. Nothing to close.`));
    return;
  }
  let closed = 0;
  db.transaction(() => {
    const updatedIds = [];
    for (const item of pending) {
      if (status === "done") {
        completeActionItem(db, item.id, { version: item.version, outcome, syncLinkedTask: false, actor: "todo-close-replied" });
      } else {
        updateActionItem(db, item.id, { status, version: item.version, actor: "todo-close-replied" });
      }
      updatedIds.push(item.id);
      closed += 1;
    }
    recordTodoArtifactsIfChanged(db, updatedIds);
  })();
  console.log(C.green(`✔ Closed ${closed} pending action(s) of email ${emailId} as ${status}.`));
  console.log(C.gray(`  来源: ${(source.subject || "").slice(0, 60)}`));
  console.log(C.gray("  仅更新本地 SQLite；关联飞书任务请用 `zy-mail todo done <id>` 逐条同步，或在飞书侧手动关闭。"));
}

// Close the loop: completing/skipping locally also completes the linked Feishu
// task so the two sides stay consistent. Feishu has no "skip" state, so both
// done and skip map to +complete there (local status keeps the distinction).
function completeFeishuTask(guid) {
  if (isAgentHandoffCaller()) return false;
  if (!config.has("feishu") || !guid) return false;
  try {
    execLarkCli(["task", "+complete", "--as", "user", "--task-id", guid, "--format", "json"], { timeout: 15000 });
    return true;
  } catch (e) {
    console.error(C.red(`  Feishu complete failed: ${(e.stderr || e.message || "").slice(0, 150)}`));
    return false;
  }
}

function markTodo(db, rawArgs, status) {
  let parsed;
  try {
    parsed = parseStrictArgs(Array.isArray(rawArgs) ? rawArgs : [rawArgs].filter((v) => v !== undefined), {
      options: status === "done" ? { "--outcome": { type: "string" } } : {},
      positionals: [{ name: "id", type: "integer", min: 1, required: true }],
    });
  } catch (error) {
    if (error?.path === "id") {
      console.error(C.red("Error: Please specify a valid numeric ID."));
    } else {
      console.error(C.red(`Error: ${error.message}`));
    }
    process.exit(1);
  }
  const id = parsed.positionals.id;
  const outcome = status === "done" ? (parsed.values["--outcome"] ?? null) : null;

  const todo = db.prepare("SELECT description, feishu_task_id, version, status, email_id FROM action_items WHERE id = ?").get(id);
  if (!todo) {
    console.error(C.red(`Error: Action item with ID ${id} not found.`));
    process.exit(1);
  }

  const agentHandoffCaller = isAgentHandoffCaller();
  if (agentHandoffCaller) {
    try {
      assertEmailNotSpam(db, todo.email_id);
    } catch (error) {
      console.error(C.red(`Error: [${error.code}] ${error.message}`));
      process.exit(1);
    }
  }
  if (status === "done") {
    try {
      const result = completeActionItem(db, id, {
        version: todo.version,
        outcome,
        actor: "todo-cli",
        completeLinkedTask: agentHandoffCaller ? undefined : completeFeishuTask,
        syncLinkedTask: !agentHandoffCaller,
      });
      if (todo.status !== result.actionItem?.status) {
        recordTodoArtifactsIfChanged(db, [id]);
      }
      console.log(C.green(`✔ Success: Marked task ${C.bold(`[ID: ${id}]`)} "${todo.description.slice(0, 40)}..." as ${C.green("完成 (done)")}.`));
      if (result.actionItem?.outcome) {
        console.log(C.gray(`  ↳ 结案结果: ${result.actionItem.outcome}`));
      }
      if (result.feishu === "completed") {
        console.log(C.gray(`  ↳ 飞书任务已同步关闭 (${todo.feishu_task_id?.slice(0, 8) || "linked"})`));
      } else if (result.feishu === "not_linked" && config.has("feishu")) {
        console.log(C.gray("  ↳ 无飞书任务关联，仅更新本地"));
      }
      if (result.warning) console.error(C.red(`  ⚠ ${result.warning}`));
    } catch (error) {
      console.error(C.red(`Error: ${error.message}`));
      process.exit(1);
    }
    return;
  }

  try {
    const updated = updateActionItem(db, id, { status, version: todo.version });
    if (todo.status !== (updated?.status ?? status)) {
      recordTodoArtifactsIfChanged(db, [id]);
    }
    const statusText = status === "done" ? C.green("完成 (done)") : C.yellow("跳过 (skipped)");
    console.log(C.green(`✔ Success: Marked task ${C.bold(`[ID: ${id}]`)} "${todo.description.slice(0, 40)}..." as ${statusText}.`));
    // Preserve the existing CLI skip behavior; WebUI intentionally exposes no
    // skip transition.  Feishu is closed best-effort for this legacy command.
    if (!agentHandoffCaller && (status === "done" || status === "skipped") && todo.feishu_task_id) {
      if (completeFeishuTask(todo.feishu_task_id)) {
        console.log(C.gray(`  ↳ 飞书任务已同步关闭 (${todo.feishu_task_id.slice(0, 8)})`));
      }
    } else if (!agentHandoffCaller && (status === "done" || status === "skipped") && config.has("feishu")) {
      console.log(C.gray("  ↳ 无飞书任务关联，仅更新本地"));
    }
  } catch (error) {
    console.error(C.red(`Error: ${error.message}`));
    process.exit(1);
  }
}

function clearExpiredTodos(db) {
  const sevenDaysAgo = getCstDate(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  
  // Find pending items past their deadline by more than 7 days
  const spamClause = isAgentHandoffCaller() ? ` AND ${nonSpamEmailSqlPredicate("e")}` : "";
  const expired = db.prepare(`
    SELECT ai.id, ai.description, ai.deadline, ai.version
    FROM action_items ai
    JOIN emails e ON e.id = ai.email_id
    WHERE ai.status = 'pending' AND ai.deadline IS NOT NULL AND ai.deadline < ?${spamClause}
  `).all(sevenDaysAgo);

  if (expired.length === 0) {
    console.log(C.green("✔ No action items expired for more than 7 days."));
    return;
  }

  db.transaction(() => {
    const updatedIds = [];
    for (const e of expired) {
      updateActionItem(db, e.id, { status: "skipped", version: e.version, actor: "todo-clear" });
      updatedIds.push(e.id);
      console.log(C.gray(`  Auto-skipped: "${e.description.slice(0, 40)}..." (deadline was ${e.deadline})`));
    }
    recordTodoArtifactsIfChanged(db, updatedIds);
  })();

  console.log(C.green(`✔ Success: Auto-skipped ${expired.length} expired pending action items.`));
}

main();
