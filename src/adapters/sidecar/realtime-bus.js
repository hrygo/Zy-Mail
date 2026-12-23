import { normalizeDesktopEvent } from "./desktop-events.js";

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    return false;
  }
}

const DESKTOP_EVENT_NAMES = new Set(["desktop_event"]);

function isMissingSchemaError(error) {
  return /no such (?:table|column)/i.test(String(error?.message || ""));
}

function readChangeToken(db, statements) {
  try {
    statements.changeToken ??= db.prepare(
      "SELECT (SELECT data_version FROM pragma_data_version) AS data_version, total_changes() AS count",
    );
    const row = statements.changeToken.get();
    if (row?.data_version === undefined || row?.count === undefined) return null;
    return row;
  } catch {
    delete statements.changeToken;
    return null;
  }
}

function readSnapshotTable(db, statements, table, sql, method = "get") {
  try {
    if (!statements[table]) {
      if (!tableExists(db, table)) return null;
      statements[table] = db.prepare(sql);
    }
    return statements[table][method]();
  } catch (error) {
    if (!isMissingSchemaError(error) && tableExists(db, table)) throw error;
    // During migration a table can disappear or change shape. Retry only the
    // affected statement on the next snapshot.
    delete statements[table];
    return null;
  }
}

function readSnapshot(db, statements) {
  const meta = readSnapshotTable(db, statements, "webui_meta",
    "SELECT value FROM webui_meta WHERE key = 'data_version'");
  const draft = readSnapshotTable(db, statements, "mail_drafts",
    "SELECT COUNT(*) AS cnt, MAX(updated_at) AS latest FROM mail_drafts");
  const request = readSnapshotTable(db, statements, "mail_approval_requests",
    "SELECT COUNT(*) AS cnt, SUM(CASE WHEN status IN ('pending','approved') THEN 1 ELSE 0 END) AS active, MAX(created_at) AS latest FROM mail_approval_requests");
  const action = readSnapshotTable(db, statements, "action_items",
    "SELECT COUNT(*) AS cnt, SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending, MAX(COALESCE(updated_at, created_at, '')) AS latest, SUM(COALESCE(version, 0)) AS vsum FROM action_items");
  // At most three rows. Starting and finishing a sync can share a timestamp and count.
  const sync = readSnapshotTable(db, statements, "webui_sync_state",
    "SELECT * FROM webui_sync_state ORDER BY kind", "all");
  const mail = readSnapshotTable(db, statements, "agent_query_generation",
    "SELECT generation FROM agent_query_generation WHERE scope = 'mail_search'");

  const draftStamp = draft ? `${draft.cnt || 0}:${draft.latest || ""}` : "";
  const requestStamp = request ? `|${request.cnt || 0}:${request.active || 0}:${request.latest || ""}` : "";
  return {
    dataVersion: Number.parseInt(meta?.value || "0", 10) || 0,
    draftStamp: draftStamp + requestStamp,
    actionStamp: action ? `${action.cnt || 0}:${action.pending || 0}:${action.vsum || 0}:${action.latest || ""}` : "",
    syncStamp: sync ? JSON.stringify(sync) : "",
    mailGeneration: mail?.generation ?? null,
  };
}

function classifyChange(previous, next, externalCommit) {
  const actionChanged = next.actionStamp !== previous.actionStamp;
  const mailChanged = previous.mailGeneration !== null && next.mailGeneration !== null
    && previous.mailGeneration !== next.mailGeneration;
  let type = null;
  if (next.dataVersion !== previous.dataVersion || actionChanged) type = "data_version";
  else if (next.draftStamp !== previous.draftStamp) type = "draft_changed";
  else if (next.syncStamp !== previous.syncStamp) type = "sync_status";
  else if (mailChanged) type = "data_version";

  // A local response can consume its version advance before the SSE is handled.
  const refreshMailbox = (actionChanged || mailChanged)
    && (externalCommit || next.dataVersion <= previous.dataVersion);
  return { type, refreshMailbox };
}

/**
 * In-process SSE realtime bus backed by loopback change notifications plus a
 * lazy cross-process SQLite metadata probe active only while clients listen.
 */
export function createRealtimeBus({
  db,
  pollIntervalMs = 1000,
  heartbeatMs = 25_000,
  maxClients = 32,
  onDataChange = null,
  desktopSnapshot = null,
} = {}) {
  const clients = new Set();
  const statements = Object.create(null);
  let pollTimer = null;
  let heartbeatTimer = null;
  let closed = false;
  let lastSnapshot = { dataVersion: 0, draftStamp: "", syncStamp: "", actionStamp: "", mailGeneration: null };
  let lastChangeToken = null;
  if (db) {
    try {
      updateBaseline();
    } catch {
      // Keep empty baseline if DB is not initialized or temporarily busy
    }
  }

  function stopTimers() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function writeEvent(client, eventName, payload) {
    if (closed || client.raw.destroyed || client.raw.writableEnded) return false;
    try {
      client.raw.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  function broadcast(eventName, payload, targets = [...clients]) {
    for (const client of targets) {
      const ok = writeEvent(client, eventName, payload);
      if (!ok) removeClient(client);
    }
  }

  function runDataChangeHook(type) {
    if (typeof onDataChange !== "function") return;
    try {
      onDataChange(type);
    } catch {
      // Auxiliary desktop summaries must never break mailbox realtime.
    }
  }

  function publish(eventName, payload) {
    if (closed || !DESKTOP_EVENT_NAMES.has(eventName)) return false;
    const event = normalizeDesktopEvent(payload);
    if (!event) return false;
    broadcast(eventName, event);
    return true;
  }

  function updateBaseline(token = readChangeToken(db, statements)) {
    const next = readSnapshot(db, statements);
    // A writer can commit during the snapshot. Keep the earlier token as the
    // polling baseline so commits after the snapshot are discovered next time.
    const readAgain = token !== null && token.data_version === lastChangeToken?.data_version
      && next.dataVersion > lastSnapshot.dataVersion;
    const observedToken = readAgain ? readChangeToken(db, statements) : token;
    const externalCommit = observedToken === null || lastChangeToken === null
      || observedToken.data_version !== lastChangeToken.data_version;
    const change = classifyChange(lastSnapshot, next, externalCommit);
    lastSnapshot = next;
    lastChangeToken = token;
    return change;
  }

  function checkExternalChanges() {
    if (closed || !db || clients.size === 0) return;
    const token = readChangeToken(db, statements);
    if (token !== null && token.data_version === lastChangeToken?.data_version
      && token.count === lastChangeToken.count) return;
    let change;
    try {
      change = updateBaseline(token);
    } catch {
      return;
    }
    const { type, refreshMailbox } = change;
    if (!type) return;
    broadcast("change", {
      type,
      dataVersion: lastSnapshot.dataVersion,
      ...(refreshMailbox ? { refreshMailbox } : {}),
      ts: new Date().toISOString(),
    });
    runDataChangeHook(type);
  }

  function ensureTimers() {
    if (closed || clients.size === 0) return;
    if (!pollTimer && db && pollIntervalMs > 0) {
      pollTimer = setInterval(checkExternalChanges, pollIntervalMs);
      pollTimer.unref?.();
    }
    if (!heartbeatTimer && heartbeatMs > 0) {
      heartbeatTimer = setInterval(() => {
        for (const client of [...clients]) {
          if (closed || client.raw.destroyed || client.raw.writableEnded) {
            removeClient(client);
            continue;
          }
          try {
            client.raw.write(": heartbeat\n\n");
          } catch {
            removeClient(client);
          }
        }
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    }
  }

  function removeClient(client) {
    if (!clients.has(client)) return;
    clients.delete(client);
    client.cleanup?.();
    if (clients.size === 0) stopTimers();
  }

  function notify(type = "data_version") {
    if (closed || clients.size === 0) return;
    const previousVersion = lastSnapshot.dataVersion;
    let refreshMailbox = false;
    if (db) {
      try {
        ({ refreshMailbox } = updateBaseline());
      } catch {
        // Keep last known snapshot on transient close
      }
    }
    const effectiveType = lastSnapshot.dataVersion > previousVersion ? "data_version" : type;
    broadcast("change", {
      type: effectiveType,
      dataVersion: lastSnapshot.dataVersion,
      ...(refreshMailbox ? { refreshMailbox } : {}),
      ts: new Date().toISOString(),
    });
    runDataChangeHook(effectiveType);
  }

  function subscribe(request, reply) {
    if (closed) {
      reply.code(503).send({ code: "REALTIME_UNAVAILABLE", message: "Realtime bus is closing" });
      return false;
    }
    if (clients.size >= maxClients) {
      reply.code(503).send({ code: "REALTIME_MAX_CLIENTS", message: "Too many realtime subscribers" });
      return false;
    }

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    raw.flushHeaders?.();

    const client = { raw, cleanup: null };
    const onDisconnect = () => removeClient(client);
    client.cleanup = () => {
      raw.off?.("close", onDisconnect);
      request.raw.off?.("close", onDisconnect);
    };
    raw.on("close", onDisconnect);
    request.raw.on("close", onDisconnect);
    const existingClients = [...clients];
    clients.add(client);

    let pendingExternalChange = null;
    if (db) {
      try {
        pendingExternalChange = updateBaseline();
      } catch {
        // Use previous cached version
      }
    }
    const ts = new Date().toISOString();
    const payload = {
      dataVersion: lastSnapshot.dataVersion,
      ...(pendingExternalChange?.refreshMailbox ? { refreshMailbox: true } : {}),
      ts,
    };
    writeEvent(client, "ready", payload);
    if (typeof desktopSnapshot === "function") {
      try {
        const snapshot = desktopSnapshot();
        if (snapshot) writeEvent(client, "desktop_snapshot", snapshot);
      } catch {
        // The mailbox stream remains usable when summary queries are unavailable.
      }
    }
    if (pendingExternalChange?.type && existingClients.length > 0) {
      broadcast("change", { type: pendingExternalChange.type, ...payload }, existingClients);
    }
    ensureTimers();
    return true;
  }

  function close() {
    closed = true;
    stopTimers();
    for (const key of Object.keys(statements)) delete statements[key];
    for (const client of [...clients]) {
      client.cleanup?.();
      try {
        if (!client.raw.destroyed && !client.raw.writableEnded) {
          client.raw.end();
        }
      } catch {
        // Ignore socket tear-down errors during shutdown
      }
    }
    clients.clear();
  }

  return Object.freeze({
    notify,
    publish,
    subscribe,
    close,
    get clientCount() {
      return clients.size;
    },
  });
}
