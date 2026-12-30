import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeR2Config, openFakeR2, tempDir } from "@factorify/testing/testing";
import { startControlPlaneServer } from "./index";
import { boot, postJson, readJson } from "./testing";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const Config = Schema.Struct({
  config: Schema.Struct({ workers: Schema.Struct({ leaseReclaimTtlSec: Schema.Number }) }),
  warnings: Schema.Array(Schema.Struct({ line: Schema.Number, setting: Schema.String, message: Schema.String })),
});

describe("settings in config.toml that do nothing", () => {
  it("are named in the log at the start and in GET /v1/config, and never stop the start", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "config.toml"), "[storage]\nr2_backup_required = true\n[workers]\nlease_reclaim_ttl_sec = 20\n");
    const { base, log } = await boot({ dir });
    const warned = log.filter((line) => line.includes("config.toml"));
    expect(warned).toEqual([
      expect.stringMatching(/config\.toml, line 2: storage\.r2_backup_required does nothing any more\. .*only when R2_ACCOUNT_ID/),
      expect.stringMatching(/config\.toml, line 4: workers\.lease_reclaim_ttl_sec cannot be 20, so 60 is used\.$/),
    ]);
    const { config, warnings } = await readJson(fetch(`${base}/v1/config`), Config);
    expect(config.workers.leaseReclaimTtlSec).toBe(60);
    expect(warnings.map(({ line, setting }) => [line, setting])).toEqual([
      [2, "storage.r2_backup_required"],
      [4, "workers.lease_reclaim_ttl_sec"],
    ]);
  });

  // @spec INV-WF-193
  it("that name folders of a machine to tidy are not in GET /v1/config, though one that does nothing is named", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "config.toml"), '[[tidy_folders]]\npath = "~/private-renders/old"\nolder_than_days = 30\n\n[[tidy_folders]]\npath = "/"\nolder_than_days = 1\n');
    const { base } = await boot({ dir });
    const text = await (await fetch(`${base}/v1/config`)).text();
    expect(text).not.toContain("private-renders");
    expect(text).not.toContain("tidyFolders");
    expect(Schema.decodeSync(Schema.fromJsonString(Config))(text).warnings.map(({ line, setting }) => [line, setting])).toEqual([[6, "tidy_folders.path"]]);
  });

  it("are none in the file the control plane writes at its first start", async () => {
    const { base, log } = await boot();
    expect((await readJson(fetch(`${base}/v1/config`), Config)).warnings).toEqual([]);
    expect(log.filter((line) => line.includes("config.toml"))).toEqual([]);
  });
});

const Health = Schema.Struct({ version: Schema.String, pageBuilt: Schema.Boolean });

describe("the workbench's page", () => {
  const build = "pnpm --filter @factorify/workbench build";
  const about = (log: ReadonlyArray<string>) => log.filter((line) => line.includes("workbench"));

  it("is missed in the log at the start, and `/` says how to build it until it is there", async () => {
    const webDistDir = join(tempDir(), "<dist>");
    const { base, log } = await boot({ webDistDir });
    expect(about(log)).toEqual([expect.stringContaining(build)]);

    for (const path of ["/", "/annotate/run_1"]) {
      const missing = await fetch(`${base}${path}`);
      expect(missing.status, path).toBe(503);
      expect(missing.headers.get("content-type"), path).toContain("text/html");
      const page = await missing.text();
      expect(page, path).toContain(build);
      expect(page, path).toContain("&lt;dist&gt;");
    }
    expect((await fetch(`${base}/v1/nothing`)).status).toBe(404);
    expect(await readJson(fetch(`${base}/health`), Health)).toMatchObject({ pageBuilt: false });

    // Built while the control plane runs, taken away, and built again: each request looks for itself.
    for (const words of ["first", "second"]) {
      mkdirSync(webDistDir);
      writeFileSync(join(webDistDir, "index.html"), `<title>${words}</title>`);
      const built = await fetch(`${base}/annotate/run_1`);
      expect(built.status).toBe(200);
      expect(await built.text()).toBe(`<title>${words}</title>`);
      expect(await readJson(fetch(`${base}/health`), Health)).toMatchObject({ pageBuilt: true });
      rmSync(webDistDir, { recursive: true });
      expect((await fetch(`${base}/`)).status).toBe(503);
    }
  });

  it("is not missed when it is there", async () => {
    const webDistDir = join(tempDir(), "dist");
    mkdirSync(webDistDir);
    writeFileSync(join(webDistDir, "index.html"), "<title>built</title>");
    const { log } = await boot({ webDistDir });
    expect(about(log)).toEqual([]);
  });
});

it("says which address is taken, and starts nothing", async () => {
  const { srv } = await boot();
  await expect(boot({ port: srv.port })).rejects.toThrow(`Cannot listen on 127.0.0.1:${srv.port}: `);
});

describe("what the control plane does by itself", () => {
  // @spec INV-DISPATCH-009, INV-DISPATCH-020, INV-DUR-021
  it("is to queue the run of a worker that went away again, and to start what a schedule is due to start", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const { srv, base } = await boot();
    const { raw } = srv.db;
    await Effect.runPromise(srv.queueAndon.pushBatch("default", { factoryId: "example-editorial", items: [{ runId: "run_a", title: "A", payloadJson: "{}" }] }));
    raw.exec(`UPDATE factory_runs SET status = 'running', attempts = 1, leased_by_worker = 'w1', lease_expires_at = '2020-01-01T00:00:00.000Z'`);
    const schedule = { name: "Due", factoryId: "example-editorial", queueId: "later", cronExpr: "* * * * *", timezone: "UTC", batchSize: 1, overlapPolicy: "skip" };
    expect((await postJson(`${base}/v1/schedules`, schedule)).status).toBe(201);
    raw.exec(`UPDATE workflow_schedules SET next_run_at = '${new Date(Date.now() - 1000).toISOString()}'`);

    await vi.advanceTimersByTimeAsync(60_000);
    const runs = () => raw.prepare(`SELECT queue_id, status FROM factory_runs ORDER BY queue_id`).all();
    await vi.waitFor(() => expect(runs()).toEqual([{ queue_id: "default", status: "queued" }, { queue_id: "later", status: "queued" }]), { timeout: 5_000 });
  });

  // @spec INV-DUR-060
  it("is to copy its database to R2, from a minute after it starts until it stops", async () => {
    const r2 = await openFakeR2();
    vi.stubGlobal("fetch", r2.fetch);
    const dir = tempDir();
    const copies = (count: number) => Effect.promise(() => vi.waitFor(() => expect(r2.uploads()).toHaveLength(count), { timeout: 5_000 }));
    await Effect.gen(function* () {
      const srv = yield* startControlPlaneServer({ host: "127.0.0.1", port: 0, dbPath: join(dir, "control-plane.db"), secretsKeyPath: join(dir, "secrets.key"), r2Config: fakeR2Config });
      yield* TestClock.adjust("1 minute");
      yield* copies(1);
      yield* srv.close();
      yield* TestClock.adjust("3 days");
      yield* copies(1);
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
  });

  it("is to move finished files to R2 when it is told to, for which it needs R2", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "config.toml"), "[storage]\nmove_local_files_to_r2 = true\n");
    const { log } = await boot({ dir });
    await vi.waitFor(() => expect(log).toContainEqual(expect.stringContaining("move_local_files_to_r2 is on, but this control plane has no R2")));
  });
});

describe("the control plane's version", () => {
  it("is what it was started from, in /health", async () => {
    const { base } = await boot({ version: "1.4.0+0a1b2c3" });
    expect(await readJson(fetch(`${base}/health`), Health)).toMatchObject({ version: "1.4.0+0a1b2c3" });
  });
});
