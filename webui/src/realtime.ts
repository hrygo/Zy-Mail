import { resolveAppPath } from "./embed-mode";

export type RealtimeChangeEvent = {
  type?: string;
  dataVersion?: number;
  refreshMailbox?: boolean;
  ts?: string;
};

export type RealtimeEventSource = {
  addEventListener: (type: string, listener: (event: MessageEvent) => void) => void;
  close: () => void;
  onerror: ((event: Event) => void) | null;
  onopen: ((event: Event) => void) | null;
};

export type SubscribeRealtimeOptions = {
  url?: string;
  debounceMs?: number;
  maxBackoffMs?: number;
  createEventSource?: (url: string) => RealtimeEventSource;
  onReady?: (event: RealtimeChangeEvent) => void;
  onChange: (event: RealtimeChangeEvent) => void;
  onConnectionChange?: (connected: boolean) => void;
};

const BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_DEBOUNCE_MS = 250;

function parseEventData(raw: unknown): RealtimeChangeEvent {
  if (typeof raw !== "string" || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as RealtimeChangeEvent) : {};
  } catch {
    return {};
  }
}

function eventPriority(type?: string): number {
  if (type === "sync_status") return 1;
  if (type === "draft_changed") return 2;
  return 3;
}

function mergePendingEvent(
  current: RealtimeChangeEvent | null,
  incoming: RealtimeChangeEvent,
): RealtimeChangeEvent {
  if (!current) return incoming;
  const nextType = eventPriority(incoming.type) >= eventPriority(current.type)
    ? incoming.type
    : current.type;
  const nextDataVersion = typeof current.dataVersion === "number" && typeof incoming.dataVersion === "number"
    ? Math.max(current.dataVersion, incoming.dataVersion)
    : (incoming.dataVersion ?? current.dataVersion);
  const refreshMailbox = current.refreshMailbox === true || incoming.refreshMailbox === true;
  return {
    ...current,
    ...incoming,
    type: nextType,
    ...(nextDataVersion !== undefined ? { dataVersion: nextDataVersion } : {}),
    ...(refreshMailbox ? { refreshMailbox: true } : {}),
  };
}

/**
 * Subscribe to the loopback SSE endpoint with coalesced refresh debouncing and
 * exponential backoff reconnects; falls back cleanly to polling when unsupported.
 */
export function subscribeRealtimeEvents({
  url = resolveAppPath("/api/events"),
  debounceMs = DEFAULT_DEBOUNCE_MS,
  maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
  createEventSource,
  onReady,
  onChange,
  onConnectionChange,
}: SubscribeRealtimeOptions): () => void {
  const factory = createEventSource
    ?? (typeof EventSource !== "undefined" ? (targetUrl: string) => new EventSource(targetUrl) as unknown as RealtimeEventSource : null);

  if (!factory) {
    onConnectionChange?.(false);
    return () => {};
  }

  let disposed = false;
  let source: RealtimeEventSource | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingEvent: RealtimeChangeEvent | null = null;
  let retryAttempt = 0;

  function clearTimers() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  function flushChange() {
    debounceTimer = null;
    if (disposed || !pendingEvent) return;
    const payload = pendingEvent;
    pendingEvent = null;
    onChange(payload);
  }

  function scheduleChange(payload: RealtimeChangeEvent) {
    pendingEvent = mergePendingEvent(pendingEvent, payload);
    if (debounceMs <= 0) {
      flushChange();
      return;
    }
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(flushChange, debounceMs);
  }

  function scheduleReconnect() {
    if (disposed || reconnectTimer !== null) return;
    const delay = Math.min(maxBackoffMs, BASE_BACKOFF_MS * 2 ** retryAttempt);
    retryAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function connect() {
    if (disposed) return;
    try {
      source = factory!(url);
    } catch {
      onConnectionChange?.(false);
      scheduleReconnect();
      return;
    }

    source.onopen = () => {
      if (disposed) return;
      retryAttempt = 0;
      onConnectionChange?.(true);
    };

    source.addEventListener("ready", (event) => {
      if (disposed) return;
      retryAttempt = 0;
      onConnectionChange?.(true);
      onReady?.(parseEventData(event?.data));
    });

    source.addEventListener("change", (event) => {
      if (disposed) return;
      scheduleChange(parseEventData(event?.data));
    });

    source.onerror = () => {
      if (disposed) return;
      source?.close();
      source = null;
      onConnectionChange?.(false);
      scheduleReconnect();
    };
  }

  connect();

  return () => {
    disposed = true;
    clearTimers();
    pendingEvent = null;
    source?.close();
    source = null;
    onConnectionChange?.(false);
  };
}
