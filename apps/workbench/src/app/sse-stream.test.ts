import { Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { beforeEach, expect, it, vi } from "vitest";
import { makeSseStream } from "./sse-stream";

/** Stands in for the browser's own, and keeps every one that was opened. */
class FakeEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly CLOSED = 2;
  static opened: Array<FakeEventSource> = [];
  readyState = FakeEventSource.CONNECTING;
  onopen = () => {};
  onerror = () => {};
  close = () => {};
  constructor() {
    super();
    FakeEventSource.opened.push(this);
    this.addEventListener("open", () => this.onopen());
    this.addEventListener("error", () => this.onerror());
  }
}

beforeEach(() => {
  FakeEventSource.opened = [];
  vi.stubGlobal("EventSource", FakeEventSource);
});

const says = (...names: ReadonlyArray<string>) => Effect.sync(() => names.forEach((name) => FakeEventSource.opened.at(-1)?.dispatchEvent(new Event(name))));

// Each event once started the page's reads again, so during a busy run they never got to answer.
it("asks for one refresh for all the events of a second", async () => {
  const heard = await Effect.gen(function* () {
    const listening = yield* makeSseStream().pipe(Stream.take(4), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    yield* says("open", ...Array.from({ length: 50 }, () => "run.message"), "agent.stream");
    yield* TestClock.adjust("1 second");
    yield* says("agent.stream", "worker.heartbeat", "agent.stream");
    yield* TestClock.adjust("1 second");
    return yield* Fiber.join(listening);
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

  expect(heard).toEqual([{ _tag: "Connected" }, { _tag: "Stale", scope: "all" }, { _tag: "Stale", scope: "conversation" }, { _tag: "Stale", scope: "dashboard" }]);
});

// A proxy answers 502 while the control plane restarts, and a browser never asks again after such an answer: the page
// then showed old data until somebody loaded it again.
it("connects again once the browser has given up, and leaves a lost connection to the browser", async () => {
  const breaks = (readyState: number) =>
    Effect.sync(() => {
      const source = FakeEventSource.opened.at(-1);
      if (source) source.readyState = readyState;
    }).pipe(Effect.andThen(says("error")), Effect.andThen(TestClock.adjust("10 seconds")), Effect.map(() => FakeEventSource.opened.length));

  await Effect.gen(function* () {
    const listening = yield* makeSseStream().pipe(Stream.take(4), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    yield* says("open");
    yield* TestClock.adjust("1 second");
    expect(yield* breaks(FakeEventSource.CONNECTING)).toBe(1);
    expect(yield* breaks(FakeEventSource.CLOSED)).toBe(2);
    yield* says("open");
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(listening)).toEqual([{ _tag: "Connected" }, { _tag: "Lost" }, { _tag: "Lost" }, { _tag: "Connected" }]);
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
});
