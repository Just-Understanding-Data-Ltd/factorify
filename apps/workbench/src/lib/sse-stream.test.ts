import { Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, expect, it, vi } from "vitest";
import { makeSseStream } from "./sse-stream";

afterEach(() => vi.unstubAllGlobals());

// Each event once started the page's reads again, so during a busy run they never got to answer.
it("asks for one refresh for all the events of a second", async () => {
  const opened: Array<EventTarget> = [];
  vi.stubGlobal("EventSource", class extends EventTarget {
    onopen = () => {};
    close = () => {};
    constructor() {
      super();
      opened.push(this);
      this.addEventListener("open", () => this.onopen());
    }
  });
  const says = (...names: ReadonlyArray<string>) => Effect.sync(() => names.forEach((name) => opened[0]?.dispatchEvent(new Event(name))));

  const heard = await Effect.gen(function* () {
    const listening = yield* makeSseStream().pipe(Stream.take(4), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
    yield* says("open", ...Array.from({ length: 50 }, () => "run.message"), "agent.stream");
    yield* TestClock.adjust("1 second");
    yield* says("agent.stream", "worker.heartbeat", "agent.stream");
    yield* TestClock.adjust("1 second");
    return yield* Fiber.join(listening);
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

  expect(heard).toEqual([{ _tag: "Connected" }, { _tag: "Stale", scope: "all" }, { _tag: "Stale", scope: "run-detail" }, { _tag: "Stale", scope: "dashboard" }]);
});
