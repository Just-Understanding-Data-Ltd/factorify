/** Reading the event stream of the control plane. `watch.test.ts` follows a real one. */
import { Effect, Stream } from "effect";
import { expect, it } from "vitest";
import { readEvents } from "./event-feed";

// As the control plane writes them, with one of its pings between two.
const SENT = 'event: connected\ndata: {"ok":true}\n\n: ping\n\nevent: run.passed\ndata: {"type":"run.passed","payload":{"note":"é: data: x"}}\n\n';

it.each([
  ["at once", SENT.length],
  ["in pieces, of which one may end in a line or in a letter", 7],
  ["byte by byte", 1],
])("has the name and the data of each event that came %s, and nothing else", async (_, size) => {
  const bytes = new TextEncoder().encode(SENT);
  const pieces = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.slice(i * size, (i + 1) * size));
  expect(await Effect.runPromise(Stream.runCollect(readEvents(Stream.fromIterable(pieces))))).toEqual([
    { name: "connected", data: '{"ok":true}' },
    { name: "run.passed", data: '{"type":"run.passed","payload":{"note":"é: data: x"}}' },
  ]);
});
