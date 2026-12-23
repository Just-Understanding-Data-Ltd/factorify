import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { makeEventBus } from "./adapters";
import { makeInstrumentation } from "./instrumentation";
import type { SseEvent } from "./schemas";
import { openTestDb } from "./use-cases/testing";

const setup = async () => {
  const db = await Effect.runPromise(openTestDb());
  const bus = makeEventBus();
  const announced: Array<SseEvent> = [];
  bus.subscribe((event) => announced.push(event));
  return { db, announced, instrumentation: makeInstrumentation(db, bus) };
};

describe("instrumentation", () => {
  it("announces an event on the bus only when the log did not already hold it", async () => {
    const { db, announced, instrumentation } = await setup();
    const saved = await Effect.runPromise(
      instrumentation.emit({ eventType: "run_created", actor: "operator", runId: "r1", queueId: "q1", payload: { armId: "a1" } }),
    );
    await Effect.runPromise(instrumentation.ingest(saved));
    expect(announced).toHaveLength(1);
    expect(announced[0]).toMatchObject({
      type: "run_created",
      payload: { eventId: saved.eventId, actor: "operator", runId: "r1", factoryId: null, queueId: "q1", armId: "a1" },
    });
    db.raw.close();
  });

  it("pages the log with an opaque cursor and refuses a malformed one", async () => {
    const { db, instrumentation } = await setup();
    for (const occurredAt of ["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "2026-01-03T00:00:00.000Z"]) {
      const evt = await Effect.runPromise(instrumentation.emit({ eventType: "run_created", actor: "operator" }));
      await Effect.runPromise(instrumentation.ingest({ ...evt, eventId: `${evt.eventId}_x`, occurredAt }));
    }
    const first = await Effect.runPromise(instrumentation.listEventsKeyset({ limit: 4 }));
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).not.toBeNull();
    const rest = await Effect.runPromise(instrumentation.listEventsKeyset({ cursor: first.nextCursor ?? "", limit: 4 }));
    expect(rest).toMatchObject({ hasMore: false, nextCursor: null });
    expect([...first.events, ...rest.events].map((event) => event.occurred_at).slice(-3)).toEqual([
      "2026-01-03T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    ]);
    expect(first.events.length + rest.events.length).toBe(6);

    const bad = await Effect.runPromiseExit(instrumentation.listEventsKeyset({ cursor: "not-a-cursor" }));
    expect(JSON.stringify(bad)).toContain('"code":"bad_request"');
    db.raw.close();
  });

  it("gives as many events as it is asked for", async () => {
    const { db, instrumentation } = await setup();
    await Effect.runPromise(Effect.forEach(Array.from({ length: 205 }), () => instrumentation.emit({ eventType: "run_created", actor: "operator", runId: "r1" })));
    expect((await Effect.runPromise(instrumentation.listEventsKeyset({ runId: "r1", limit: 1000 }))).events).toHaveLength(205);
    db.raw.close();
  });
});
