import { afterEach, describe, expect, test, vi } from "vitest";
import { subscribeRealtimeEvents, type RealtimeEventSource } from "./realtime";

class MockEventSource implements RealtimeEventSource {
  static instances: MockEventSource[] = [];
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  private listeners = new Map<string, Array<(event: MessageEvent) => void>>();

  constructor(public readonly url: string) {
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, data?: unknown) {
    const payload = data === undefined ? "" : JSON.stringify(data);
    if (type === "open") {
      this.onopen?.(new Event("open"));
      return;
    }
    if (type === "error") {
      this.onerror?.(new Event("error"));
      return;
    }
    const evt = { data: payload } as MessageEvent;
    for (const listener of this.listeners.get(type) ?? []) {
      listener(evt);
    }
  }

  close() {
    this.closed = true;
  }
}

describe("subscribeRealtimeEvents", () => {
  afterEach(() => {
    MockEventSource.instances = [];
    vi.useRealTimers();
  });

  test("falls back silently when EventSource is unavailable", () => {
    const onChange = vi.fn();
    const onConnectionChange = vi.fn();
    const stop = subscribeRealtimeEvents({ onChange, onConnectionChange });
    expect(onConnectionChange).toHaveBeenCalledWith(false);
    expect(onChange).not.toHaveBeenCalled();
    stop();
  });

  test("coalesces burst change events and reconnects with backoff after errors", () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    const onReady = vi.fn();
    const onConnectionChange = vi.fn();

    const stop = subscribeRealtimeEvents({
      debounceMs: 250,
      createEventSource: (url) => new MockEventSource(url),
      onReady,
      onChange,
      onConnectionChange,
    });

    const first = MockEventSource.instances[0];
    expect(first.url).toBe("/api/events");
    first.emit("ready", { dataVersion: 3 });
    expect(onReady).toHaveBeenCalledWith({ dataVersion: 3 });
    expect(onConnectionChange).toHaveBeenLastCalledWith(true);

    // Rapid burst coalesces into a single refresh callback, keeping the highest-priority
    // event type (data_version > draft_changed > sync_status) and maximum dataVersion.
    first.emit("change", { type: "data_version", dataVersion: 4 });
    first.emit("change", { type: "draft_changed", dataVersion: 5 });
    first.emit("change", { type: "sync_status", dataVersion: 4 });
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(250);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ type: "data_version", dataVersion: 5 });

    // Error triggers close and reconnect after 1s base backoff.
    first.emit("error");
    expect(first.closed).toBe(true);
    expect(onConnectionChange).toHaveBeenLastCalledWith(false);
    vi.advanceTimersByTime(999);
    expect(MockEventSource.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(MockEventSource.instances).toHaveLength(2);

    stop();
    expect(MockEventSource.instances[1].closed).toBe(true);
  });

  test("preserves a requested mailbox refresh for one coalesced dispatch", () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    const stop = subscribeRealtimeEvents({
      createEventSource: (url) => new MockEventSource(url),
      onChange,
    });
    try {
      const source = MockEventSource.instances[0];
      source.emit("change", { type: "data_version", dataVersion: 5, refreshMailbox: true });
      source.emit("change", { type: "sync_status", dataVersion: 5, refreshMailbox: false });
      vi.advanceTimersByTime(250);
      expect(onChange).toHaveBeenLastCalledWith({ type: "data_version", dataVersion: 5, refreshMailbox: true });

      source.emit("change", { type: "sync_status", dataVersion: 5 });
      vi.advanceTimersByTime(250);
      expect(onChange).toHaveBeenLastCalledWith({ type: "sync_status", dataVersion: 5 });
    } finally {
      stop();
    }
  });
});
