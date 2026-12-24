import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { get, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { fakeR2Config, interceptFetch, must, openFakeR2, tempDir } from "@factorify/testing/testing";
import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { boot as bootPlane, readJson, Refused } from "./testing";

const token = "worker-secret-token";
const Stored = Schema.Struct({ uri: Schema.String, sha256: Schema.String, mimeType: Schema.String, bytes: Schema.Number });

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("files a worker sends for a run it holds", () => {
  /** A control plane where worker w1 holds attempt 2 of run_a. */
  const boot = async (options: Parameters<typeof bootPlane>[0] = {}) => {
    const dir = tempDir();
    writeFileSync(join(dir, "config.toml"), "[storage]\nworker_upload_max_mb = 1\n");
    const cp = await bootPlane({ dir, workerBearerToken: token, ...options });
    const { raw } = cp.srv.db;
    await Effect.runPromise(
      cp.srv.queueAndon.pushBatch("default", {
        factoryId: "example-editorial",
        items: [{ runId: "run_a", title: "A", payloadJson: "{}" }],
      }),
    );
    raw
      .prepare(`UPDATE factory_runs SET status = 'running', attempts = 2, leased_by_worker = 'w1', lease_expires_at = ? WHERE id = 'run_a'`)
      .run(new Date(Date.now() + 60_000).toISOString());
    const send = (
      body: string,
      over: { worker?: string; run?: string; name?: string; attempt?: string; sha?: string; auth?: string; type?: string } = {},
    ) =>
      fetch(
        `${cp.base}/v1/workers/${over.worker ?? "w1"}/runs/${over.run ?? "run_a"}/files/${over.name ?? "clip.mp4"}?attempt=${over.attempt ?? "2"}`,
        {
          method: "PUT",
          headers: {
            Authorization: over.auth ?? `Bearer ${token}`,
            "Content-Type": over.type ?? "video/mp4",
            "x-artifact-sha256": over.sha ?? sha256(body),
          },
          body,
        },
      );
    const artifactCount = () => Number(raw.prepare(`SELECT COUNT(*) AS n FROM artifacts`).get()?.["n"]);
    const folder = join(dir, "artifacts", "run_a", "attempt-2");
    const files = () => (existsSync(folder) ? readdirSync(folder) : []);
    return { ...cp, dir, raw, send, artifactCount, folder, files };
  };

  it("stores the file and serves it at once; sending it again answers the same artifact", async () => {
    const { base, send, artifactCount, files } = await boot();
    const first = await send("the film");
    expect(first.status).toBe(201);
    const stored = await readJson(first, Stored);
    expect(stored).toMatchObject({ sha256: sha256("the film"), mimeType: "video/mp4", bytes: 8 });
    expect(await readJson(send("the film"), Stored)).toEqual(stored);
    expect(artifactCount()).toBe(1);
    expect(files()).toEqual(["clip.mp4"]);
    const served = await fetch(`${base}/v1/artifacts/run_a/clip.mp4`);
    expect(served.headers.get("content-type")).toBe("video/mp4");
    expect(await served.text()).toBe("the film");
  });

  it("serves films, sounds and pictures of every kind to be shown, and a page of another's making only to be saved", async () => {
    const { base, send } = await boot();
    const served = async (name: string, type: string) => {
      await readJson(send(name, { name, type }), Stored);
      const { headers } = await fetch(`${base}/v1/artifacts/run_a/${name}`);
      expect(headers.get("content-security-policy")).toMatch(/^sandbox; default-src 'none'/);
      return [headers.get("content-type"), headers.get("content-disposition")];
    };
    for (const [name, type] of [["take.mov", "video/quicktime"], ["voice.wav", "audio/wav"], ["loop.gif", "image/gif"], ["chart.svg", "image/svg+xml"]] as const) {
      expect(await served(name, type)).toEqual([type, null]);
    }
    // Without its characters named, a browser shows every accent and curly quote as two or three wrong ones.
    expect(await served("notes.txt", "text/plain")).toEqual(["text/plain; charset=utf-8", null]);
    expect(await served("page.html", "text/html")).toEqual(["application/octet-stream", "attachment"]);
  });

  // @spec INV-WF-033
  it("never changes a file it has recorded", async () => {
    const { base, send } = await boot();
    await readJson(send("first"), Stored);
    expect((await send("second")).status).toBe(400);
    expect(await (await fetch(`${base}/v1/artifacts/run_a/clip.mp4`)).text()).toBe("first");
  });

  // @spec INV-DISPATCH-001
  it.each([
    ["a name that climbs", { name: "..%2F..%2Fescape.txt" }, 400],
    ["a name with a backslash", { name: "a%5Cb.txt" }, 400],
    ["a hidden name", { name: ".profile" }, 400],
    ["a run id that climbs", { run: "..%2Frun_a" }, 400],
    ["malformed encoding", { name: "%E0%A4%A" }, 400],
    ["a hash that is not the file's", { sha: sha256("other") }, 400],
    ["no hash", { sha: "" }, 400],
    ["an attempt that is no number", { attempt: "two" }, 400],
    ["another worker", { worker: "w2" }, 409],
    ["no attempt", { attempt: "" }, 400],
    ["an earlier attempt", { attempt: "1" }, 409],
    ["a run that does not exist", { run: "run_b" }, 409],
    ["a wrong token", { auth: "Bearer guess" }, 401],
  ])("refuses %s and keeps nothing", async (_, over, status) => {
    const { send, artifactCount, files, dir } = await boot();
    expect((await send("the film", over)).status).toBe(status);
    expect(artifactCount()).toBe(0);
    expect(files()).toEqual([]);
    expect(existsSync(join(dir, "escape.txt"))).toBe(false);
  });

  it("refuses a file over the limit, whether or not its length was announced", async () => {
    const { base, send, artifactCount, files } = await boot();
    const big = "x".repeat(3 * 1024 * 1024);
    const announced = await send(big);
    expect(announced.status).toBe(413);
    expect((await readJson(announced, Refused)).code).toBe("payload_too_large");
    // A stream has no length to announce, and fetch wants `duplex` for one.
    const streamed = {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "x-artifact-sha256": sha256(big) },
      body: new Blob([big]).stream(),
      duplex: "half",
    };
    const unannounced = await fetch(`${base}/v1/workers/w1/runs/run_a/files/clip.mp4?attempt=2`, streamed);
    expect(unannounced.status).toBe(413);
    expect(artifactCount()).toBe(0);
    expect(files()).toEqual([]);
  });

  it("refuses a lease that has run out", async () => {
    const { raw, send, artifactCount, folder } = await boot();
    raw.prepare(`UPDATE factory_runs SET lease_expires_at = ? WHERE id = 'run_a'`).run(new Date(Date.now() - 1000).toISOString());
    expect((await send("the film")).status).toBe(409);
    expect(artifactCount()).toBe(0);
    // Refused before anything was received, so it cannot fill the disk.
    expect(existsSync(folder)).toBe(false);
  });

  // @spec INV-WF-033
  it("keeps nothing when the lease moves on, or the worker disappears, while the file is on its way", async () => {
    const { raw, srv, artifactCount, files } = await boot();
    const half = (attempt: number) => {
      const socket = connect(srv.port, "127.0.0.1");
      socket.write(
        `PUT /v1/workers/w1/runs/run_a/files/clip.mp4?attempt=${attempt} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\n` +
          `x-artifact-sha256: ${sha256("the film")}\r\nContent-Length: 8\r\n\r\nthe `,
      );
      return socket;
    };
    const started = () => vi.waitFor(() => expect(files()).toHaveLength(1));
    const moved = half(2);
    await started();
    const answer = new Promise<string>((resolve) => moved.once("data", (data) => resolve(data.toString())));
    raw.prepare(`UPDATE factory_runs SET leased_by_worker = 'w2' WHERE id = 'run_a'`).run();
    moved.write("film");
    expect(await answer).toContain("409");
    moved.destroy();
    raw.prepare(`UPDATE factory_runs SET leased_by_worker = 'w1' WHERE id = 'run_a'`).run();
    const gone = half(2);
    await started();
    gone.destroy();
    await vi.waitFor(() => expect(files()).toEqual([]));
    await tick(20);
    expect(artifactCount()).toBe(0);
  });

  it("refuses a run folder that links out of the artifacts root", async () => {
    const { dir, send } = await boot();
    const outside = join(dir, "outside");
    mkdirSync(outside);
    mkdirSync(join(dir, "artifacts"), { recursive: true });
    symlinkSync(outside, join(dir, "artifacts", "run_a"));
    expect((await send("the film")).status).toBe(400);
    expect(readdirSync(join(outside, "attempt-2"))).toEqual([]);
  });

  it("puts the file in R2 when the control plane has it", async () => {
    const puts: Array<{ url: string; sha: string | null; body: string }> = [];
    const { send, raw, files } = await boot({
      r2Config: fakeR2Config,
    });
    const put = async (request: Request) => {
      puts.push({ url: request.url, sha: request.headers.get("x-amz-content-sha256"), body: await request.text() });
      return new Response(null, { status: 200 });
    };
    interceptFetch((url, init) => (url.includes("r2.cloudflarestorage.com") ? put(new Request(url, init)) : undefined));
    const stored = await readJson(send("the film"), Stored);
    expect(stored.uri).toBe("r2://media/runs/run_a/attempt-2/clip.mp4");
    expect(puts).toMatchObject([{ sha: sha256("the film"), body: "the film" }]);
    expect(must(puts[0], "a put").url).toContain("/media/runs/run_a/attempt-2/clip.mp4");
    expect(raw.prepare(`SELECT backend, storage_key FROM artifacts`).get()).toEqual({
      backend: "cloudflare-r2",
      storage_key: "runs/run_a/attempt-2/clip.mp4",
    });
    expect(files()).toEqual([]);
  });

  // @spec INV-WF-052
  it("gives the worker that holds a run a published file by its address, before and after it moved to R2", async () => {
    const r2 = await openFakeR2();
    const { base, send, folder, dir } = await boot({ r2Config: fakeR2Config });
    const read = (uri: string, over: { readonly attempt?: string; readonly auth?: string; readonly worker?: string } = {}) =>
      fetch(`${base}/v1/workers/${over.worker ?? "w1"}/runs/run_a/published-file?${new URLSearchParams({ attempt: over.attempt ?? "2", uri })}`, {
        headers: { Authorization: over.auth ?? `Bearer ${token}` },
      });
    vi.stubGlobal("fetch", r2.fetch);
    // A child of the run published it, on a machine that knows the folder by another path.
    const published = join(dir, "artifacts", "run_child", "attempt-1", "clip.mp4");
    mkdirSync(join(published, ".."), { recursive: true });
    writeFileSync(published, "the film");
    expect(await (await read(`file://${published}`)).text()).toBe("the film");
    await send("sent to R2");
    r2.objects.set("runs/run_child/attempt-1/clip.mp4", Buffer.from("the film"));
    rmSync(published);
    expect(await (await read(`file://${published}`)).text()).toBe("the film");
    expect(await (await read("file:///mnt/share/run_child/attempt-1/clip.mp4")).text()).toBe("the film");
    // As the journal has it of a file that went to R2 at once, here or before its run was brought in from another control plane.
    for (const bucket of [fakeR2Config.bucket, "theirs"]) expect(await (await read(`r2://${bucket}/runs/run_child/attempt-1/clip.mp4`)).text()).toBe("the film");

    const secret = join(dir, "attempt-1", "secrets.key");
    mkdirSync(join(secret, ".."));
    writeFileSync(secret, "secret");
    const refusals = [
      [read(`file://${published}`, { auth: "Bearer guess" }), 401],
      [read(`file://${published}`, { attempt: "1" }), 409],
      [read(`file://${published}`, { worker: "w2" }), 409],
      [read(`file://${dir}/config.toml`), 400],
      [read("https://example.com/run_child/attempt-1/clip.mp4"), 400],
      [read("r2://media/backups/sqlite/factorify.db"), 400],
      [read(`file://${secret}`), 401],
      [read(`file://${folder}/none.mp4`), 404],
    ] as const;
    for (const [answer, status] of refusals) expect((await answer).status).toBe(status);
  });

  // A film on pause holds its connection open for as long as its page does.
  it("stops within seconds while a client holds a half-read file", async () => {
    const { base, srv, raw, folder, close } = await boot();
    const film = join(folder, "film.mp4");
    mkdirSync(folder, { recursive: true });
    writeFileSync(film, Buffer.alloc(50 * 1024 * 1024));
    await Effect.runPromise(
      srv.runArtifacts.record({ runId: "run_a", filename: "film.mp4", mimeType: "video/mp4", backend: "local-fs", storageKey: "run_a/attempt-2/film.mp4", uri: `file://${film}`, sha256: "0", bytes: 1, retentionClass: "final" }),
    );
    const paused = await new Promise<IncomingMessage>((resolve) => get(`${base}/v1/artifacts/run_a/film.mp4`, resolve));
    paused.on("error", () => undefined);
    await new Promise<void>((resolve) => paused.once("data", () => resolve(void paused.pause())));
    expect(await Promise.race([close().then(() => "stopped"), tick(8_000).then(() => "still open")])).toBe("stopped");
    expect(raw.isOpen).toBe(false);
    paused.destroy();
  }, 15_000);

  it("answers with an error of the server, which a worker tries again on, when a file is in R2 and it has no R2 settings", async () => {
    const { base, raw } = await boot();
    raw
      .prepare(
        `INSERT INTO artifacts (id, run_id, filename, mime_type, backend, storage_key, uri, sha256, bytes, created_at)
         VALUES ('a1', 'run_child', 'clip.mp4', 'video/mp4', 'cloudflare-r2', 'runs/run_child/attempt-1/clip.mp4', 'r2://media/runs/run_child/attempt-1/clip.mp4', 'x', 1, '2026-12-21T00:00:00Z')`,
      )
      .run();
    const uri = "file:///artifacts/run_child/attempt-1/clip.mp4";
    for (const answer of [
      await fetch(`${base}/v1/workers/w1/runs/run_a/published-file?${new URLSearchParams({ attempt: "2", uri })}`, { headers: { Authorization: `Bearer ${token}` } }),
      await fetch(`${base}/v1/artifacts/run_child/clip.mp4`),
    ]) {
      expect(answer.status).toBe(500);
      expect((await readJson(answer, Refused)).error).toBe("The file is in R2 at r2://media/runs/run_child/attempt-1/clip.mp4, and this control plane has no R2 settings");
    }
  });
});
