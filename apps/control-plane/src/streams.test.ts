/** What happens to an answer that is still being sent when its reader goes away, or stops reading. */
import { once } from "node:events";
import { createConnection } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { fakeR2Config, interceptFetch } from "@factorify/testing/testing";
import { expect, it, onTestFinished, vi } from "vitest";
import { boot } from "./testing";

it("lets go of a film in R2 whose player has gone before R2 answered, as each seek does", async () => {
  const { srv, base } = await boot({ r2Config: fakeR2Config });
  srv.db.raw
    .prepare(
      `INSERT INTO artifacts (id, run_id, filename, mime_type, backend, storage_key, uri, sha256, bytes, created_at)
       VALUES ('a1', 'run-r2', 'final.mp4', 'video/mp4', 'cloudflare-r2', 'runs/run-r2/final.mp4', 'r2://media/runs/run-r2/final.mp4', 'x', 100, '2026-12-21T00:00:00Z')`,
    )
    .run();
  let [asked, letGo] = [false, false];
  const film = new ReadableStream({ pull: (stream) => stream.enqueue(new Uint8Array(64 * 1024)), cancel: () => void (letGo = true) });
  interceptFetch((url) => {
    if (!url.includes("r2.cloudflarestorage.com")) return undefined;
    asked = true;
    return sleep(300).then(() => new Response(film, { status: 206 }));
  });
  const player = new AbortController();
  const seek = fetch(`${base}/v1/artifacts/run-r2/final.mp4`, { headers: { Range: "bytes=0-" }, signal: player.signal }).catch(() => undefined);
  await vi.waitFor(() => expect(asked).toBe(true));
  player.abort();
  await seek;
  await vi.waitFor(() => expect(letGo).toBe(true));
});

it("hangs up on a reader of the live events that has stopped reading, and does not keep all that happens for it", async () => {
  const { srv } = await boot();
  const reader = createConnection(srv.port, "127.0.0.1");
  onTestFinished(() => void reader.destroy());
  reader.on("error", () => undefined);
  reader.write("GET /v1/events HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
  await once(reader, "data");
  reader.pause();
  expect(srv.bus.subscriberCount()).toBe(1);
  for (let sent = 0; sent < 64 && srv.bus.subscriberCount() > 0; sent += 1) {
    srv.bus.emit("run.message", { text: "x".repeat(1024 * 1024) });
    await sleep(5);
  }
  expect(srv.bus.subscriberCount()).toBe(0);
});
