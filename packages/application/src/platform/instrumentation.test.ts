import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeEventBus } from "./adapters";
import { makeInstrumentation } from "./instrumentation";
import type { SseEvent } from "./schemas";
import { openTestDb } from "./testing";

const setup = () => Effect.gen(function* () {
  const db = yield* openTestDb();
  const bus = makeEventBus();
  const announced: Array<SseEvent> = [];
  bus.subscribe((event) => announced.push(event));
  return { db, announced, instrumentation: makeInstrumentation(db, bus) };
});

describe("instrumentation", () => {
  it.effect("announces an event on the bus only when the log did not already hold it", () => Effect.gen(function* () {
    const { announced, instrumentation } = yield* setup();
    const saved = yield* instrumentation.emit({ eventType: "run_created", actor: "operator", runId: "r1", queueId: "q1", payload: { armId: "a1" } });
    yield* instrumentation.ingest(saved);
    expect(announced).toHaveLength(1);
    expect(announced[0]).toMatchObject({
      type: "run_created",
      payload: { eventId: saved.eventId, actor: "operator", runId: "r1", factoryId: null, queueId: "q1", armId: "a1" },
    });
  }));

  it.effect("pages the log with an opaque cursor and refuses a malformed one", () => Effect.gen(function* () {
    const { instrumentation } = yield* setup();
    for (const occurredAt of ["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "2026-01-03T00:00:00.000Z"]) {
      const evt = yield* instrumentation.emit({ eventType: "run_created", actor: "operator" });
      yield* instrumentation.ingest({ ...evt, eventId: `${evt.eventId}_x`, occurredAt });
    }
    const first = yield* instrumentation.listEventsKeyset({ limit: 4 });
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).not.toBeNull();
    const rest = yield* instrumentation.listEventsKeyset({ cursor: first.nextCursor ?? "", limit: 4 });
    expect(rest).toMatchObject({ hasMore: false, nextCursor: null });
    expect([...first.events, ...rest.events].map((event) => event.occurred_at).slice(-3)).toEqual([
      "2026-01-03T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    ]);
    expect(first.events.length + rest.events.length).toBe(6);

    const bad = yield* Effect.exit(instrumentation.listEventsKeyset({ cursor: "not-a-cursor" }));
    expect(JSON.stringify(bad)).toContain('"code":"bad_request"');
  }));

  it.effect("gives as many events as it is asked for", () => Effect.gen(function* () {
    const { instrumentation } = yield* setup();
    yield* Effect.forEach(Array.from({ length: 205 }), () => instrumentation.emit({ eventType: "run_created", actor: "operator", runId: "r1" }));
    expect((yield* instrumentation.listEventsKeyset({ runId: "r1", limit: 1000 })).events).toHaveLength(205);
  }));
});
