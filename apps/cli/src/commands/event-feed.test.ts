/** Reading the event stream of the control plane, and the feed that is made of it and of the event log. `watch.test.ts` follows a real one. */
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import type { ControlPlaneFetch } from "@factorify/application/control-plane/catalog";
import { Effect, Option, Stream } from "effect";
import { makeControlPlane } from "../control-plane";
import { makeEventFeed, readEvents } from "./event-feed";

// As the control plane writes them, with one of its pings between two. A line separator comes with text from a web page.
const NOTE = "é: data: x\u2028y";
const SENT = `event: connected\ndata: {"ok":true}\n\n: ping\n\nevent: run.passed\ndata: {"type":"run.passed","payload":{"note":"${NOTE}"}}\n\n`;

it.effect.each([
  ["at once", SENT.length * 2],
  ["in pieces, of which one may end in a line or in a letter", 7],
  ["byte by byte", 1],
] as const)("has the name and the data of each event that came %s, and nothing else", ([, size]) => Effect.gen(function* () {
  const bytes = new TextEncoder().encode(SENT);
  const pieces = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.slice(i * size, (i + 1) * size));
  expect(yield* Stream.runCollect(readEvents(Stream.fromIterable(pieces)))).toEqual([
    { name: "connected", data: '{"ok":true}' },
    { name: "run.passed", data: `{"type":"run.passed","payload":{"note":"${NOTE}"}}` },
  ]);
}));

describe("the feed", () => {
  afterEach(() => void vi.useRealTimers());

  const at = (id: number) => new Date(Date.UTC(2026, 0, 1) + id * 1_000).toISOString();
  const inLog = (id: number) => ({
    event_id: `e${id}`, event_type: "run_claimed", occurred_at: at(id), actor: "w1", run_id: "r1", factory_id: "f", queue_id: "default",
    stage_id: null, worker_id: "w1", payload_json: "{}", schema_version: "1", source: "control-plane", trace_id: null, session_id: null,
  });
  const live = (id: number) => {
    const payload = { eventId: `e${id}`, actor: "w1", runId: "r1", factoryId: "f", queueId: "default", stageId: null, workerId: "w1", schemaVersion: "1", source: "control-plane" };
    return `event: run_claimed\ndata: ${JSON.stringify({ type: "run_claimed", timestamp: at(id), payload })}\n\n`;
  };
  const until = (last: number) => Array.from({ length: last }, (_, i) => `e${i + 1}`);

  /** Follows the run `r1` of a control plane with this event log, whose connections say this and then nothing more, up to the event `e<last>`. */
  const follow = (log: Array<number>, says: string, last: number) => {
    let connections = 0;
    const fetch: ControlPlaneFetch = async (url) => {
      const { pathname, searchParams } = new URL(String(url));
      if (pathname === "/v1/events") {
        connections += 1;
        const body = new ReadableStream<Uint8Array>({ start: (to) => to.enqueue(new TextEncoder().encode(`event: connected\ndata: {"ok":true}\n\n${says}`)) });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      const from = Number(searchParams.get("cursor") ?? 0);
      const newestFirst = [...log].sort((a, b) => b - a);
      const hasMore = from + 200 < log.length;
      return Response.json({ events: newestFirst.slice(from, from + 200).map(inLog), hasMore, nextCursor: hasMore ? String(from + 200) : null });
    };
    const plane = makeControlPlane({ baseUrl: "http://plane.example", workerToken: "", operatorToken: "", fetch });
    const feed = makeEventFeed(plane, { types: ["run_claimed"], runId: "r1" });
    const got: Array<string> = [];
    const take = ({ eventId }: { readonly eventId: string }) => {
      got.push(eventId);
      return eventId === `e${last}` ? Option.some(got) : Option.none();
    };
    const listening = Effect.map(feed.missed, (events) => Option.firstSomeOf(events.map(take)));
    const done = Effect.runPromise(feed.listen({ say: () => undefined, listening, happened: (event) => Effect.sync(() => take(event)) }));
    return { got, done, connections: () => connections };
  };

  it("gives an event once that is in the log and comes live as well", async () => {
    expect(await follow([1, 2], live(2) + live(2) + live(3), 3).done).toEqual(until(3));
  });

  it("gives all that was missed, in order, however much it is", async () => {
    expect(await follow(Array.from({ length: 450 }, (_, i) => i + 1), "", 450).done).toEqual(until(450));
  });

  it("takes a connection for gone that has said nothing for a minute, though it looks open", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const log = [1];
    const { got, done, connections } = follow(log, "", 2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(got).toEqual(until(1));
    log.push(2);
    await vi.advanceTimersByTimeAsync(58_000);
    expect(connections()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await done).toEqual(until(2));
  });
});
