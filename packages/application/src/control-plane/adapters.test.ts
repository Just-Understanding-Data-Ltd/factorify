import { describe, expect, it, vi } from "vitest";
import { makeEventBus } from "./adapters";

describe("makeEventBus", () => {
  // Kept open by keep-alive pings, its tab would look connected and hear nothing more.
  it("tells an evicted subscriber so its connection can be closed", () => {
    const bus = makeEventBus();
    const subscribers = Array.from({ length: 129 }, () => ({ received: vi.fn<() => void>(), evicted: vi.fn<() => void>() }));
    for (const subscriber of subscribers) bus.subscribe(subscriber.received, subscriber.evicted);
    const evicted = subscribers.map((subscriber) => subscriber.evicted);
    const received = subscribers.map((subscriber) => subscriber.received);

    expect(bus.subscriberCount()).toBe(128);
    expect(evicted[0]).toHaveBeenCalledTimes(1);
    expect(evicted.slice(1).every((fn) => fn.mock.calls.length === 0)).toBe(true);

    bus.emit("run.created", { runId: "run_1" });
    expect(received[0]).not.toHaveBeenCalled();
    expect(received[128]).toHaveBeenCalledTimes(1);
  });

  it("does not call onEvict when the subscriber leaves on its own", () => {
    const bus = makeEventBus();
    const onEvict = vi.fn<() => void>();
    const unsubscribe = bus.subscribe(() => undefined, onEvict);
    unsubscribe();
    expect(bus.subscriberCount()).toBe(0);
    expect(onEvict).not.toHaveBeenCalled();
  });
});
