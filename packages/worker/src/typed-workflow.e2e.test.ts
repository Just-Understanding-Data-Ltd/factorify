/** Typed workflows from the queue to the finished file: a real control plane, real workers, and small programs for the rest. */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { must, readJson, testServers } from "@factorify/control-plane/test-http";
import { agent, type AnyWorkflow, command, humanReview, judge, publishFile, step, workflow } from "@tx-agent-kit/sdk";
import { Effect, Fiber, Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorker, type WorkerOptions } from "./create-worker";

const { boot, tempDir } = testServers();
const running: Array<Fiber.Fiber<never, { readonly message: string }>> = [];
// Vitest runs this before the hook that closes the control planes.
afterEach(async () => {
  await Promise.all(running.splice(0).map((worker) => Effect.runPromise(Fiber.interrupt(worker))));
  vi.unstubAllEnvs();
});

const TOKEN = "worker-token";
const node = (body: string, ...args: ReadonlyArray<string>) => [process.execPath, "-e", `const fs=require("node:fs");${body}`, ...args] as const;
const lines = (file: string): ReadonlyArray<string> => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);

const RunView = Schema.Struct({ run: Schema.Struct({ status: Schema.String, attempts: Schema.Number, cost_millicents: Schema.Number, last_error: Schema.NullOr(Schema.String) }) });
const Entries = Schema.Struct({ entries: Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.String })) });
const Approvals = Schema.Struct({ approvals: Schema.Array(Schema.Struct({ id: Schema.String, run_id: Schema.String })) });

/** A control plane with one factory, which makes runs of `made`. */
const factoryFor = async (made: AnyWorkflow) => {
  const verticalsDir = tempDir();
  mkdirSync(join(verticalsDir, "lab"));
  const plugin = {
    id: "lab",
    name: "Lab",
    version: "1",
    rubrics: [{ id: "rb", name: "R", version: "1", passThreshold: 80, criteriaJson: "[]" }],
    factories: [{ id: "lab-factory", name: "Lab", version: "1", outputType: "text/markdown", workflow: { name: made.name, version: made.version }, defaultRubricId: "rb", approvalMode: "needs_human_approve" }],
    arms: [],
  };
  writeFileSync(join(verticalsDir, "lab", "index.mjs"), `export const plugin = ${JSON.stringify(plugin)};`);
  const dir = tempDir();
  // A run handed back by a worker that stops is tried again at once, not after 30 seconds.
  writeFileSync(join(dir, "config.toml"), "[retry]\ninitial_interval_sec = 0\n");
  const { base } = await boot({ dir, verticalsDir, workerBearerToken: TOKEN });
  const post = async (path: string, body: object) => {
    const response = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
    return response;
  };
  const view = async (runId: string) => (await readJson(fetch(`${base}/v1/runs/${runId}`), RunView)).run;
  return {
    base,
    push: (runId: string, input: Schema.JsonObject) =>
      post("/v1/queues/default/push", { factoryId: "lab-factory", items: [{ runId, title: "Tides", payloadJson: JSON.stringify(input) }] }),
    view,
    until: (runId: string, status: string) =>
      vi.waitFor(async () => expect(await view(runId)).toMatchObject({ status }), { timeout: 20_000, interval: 50 }),
    entries: async (runId: string) => (await readJson(fetch(`${base}/v1/runs/${runId}/entries`), Entries)).entries,
    review: async (runId: string, answer: object) => {
      const { approvals } = await readJson(fetch(`${base}/v1/approvals`), Approvals);
      const { id } = must(approvals.find(({ run_id }) => run_id === runId), "an approval");
      await post(`/v1/approvals/${id}/resolve`, { reviewer: "sam", ...answer });
    },
    /** Start a worker, and answer once it takes work. */
    work: (name: string, options: Pick<WorkerOptions, "workflows" | "lanes"> & Partial<WorkerOptions>) =>
      new Promise<Fiber.Fiber<never, { readonly message: string }>>((resolve, reject) => {
        const worker = Effect.runFork(
          createWorker({ url: base, token: TOKEN, name, pollIntervalMs: 50, heartbeatIntervalMs: 500, onStarted: () => resolve(worker), ...options }).run(),
        );
        running.push(worker);
        worker.addObserver((exit) => reject(new Error(`The worker ended: ${JSON.stringify(exit)}`)));
      }),
  };
};

/** A `claude` that answers with a short name for its question, and keeps every question. */
const fakeClaude = (): string => {
  const bin = tempDir();
  writeFileSync(
    join(bin, "claude"),
    `#!${process.execPath}
const fs = require("node:fs");
if (process.argv[2] === "auth") process.exit(1);
const asked = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(join(bin, "asked"))}, JSON.stringify(asked) + "\\n");
console.log(JSON.stringify({ type: "result", session_id: "native-" + process.pid, result: asked.includes("sent back") ? "Second draft" : "First draft" }));
`,
  );
  chmodSync(join(bin, "claude"), 0o755);
  vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
  return join(bin, "asked");
};

const Topic = Schema.Struct({ topic: Schema.String });

describe("a typed workflow, end to end", () => {
  it("goes through two machines, an agent, a judge and a reviewer who sends it back once", async () => {
    const asked = fakeClaude();
    const film = workflow("film", { version: 1, input: Topic }, ({ topic }) =>
      Effect.gen(function* () {
        const facts = yield* step("facts", command(node("console.log('Facts on '+process.argv[1])", topic)));
        const draft = yield* step("draft", agent({ prompt: `Write with: ${facts}` }));
        const verdict = yield* judge("check", command(node("console.log(JSON.stringify({score:91}))")));
        const clip = yield* step(
          "shoot",
          { needs: ["gpu"] },
          Effect.gen(function* () {
            yield* command(node("fs.writeFileSync('clip.md',process.argv[1]);console.log(JSON.stringify({costMillicents:25,providerId:'camera'}))", draft));
            return yield* publishFile("clip.md");
          }),
        );
        yield* humanReview("approve", { rewindTo: "draft", show: { score: verdict.score } });
        return clip;
      }),
    );
    const lab = await factoryFor(film);
    await lab.push("run_film", { topic: "tides" });
    await lab.work("desk", { workflows: [film], lanes: "agent=1" });
    await vi.waitFor(async () => expect((await lab.entries("run_film")).map(({ name }) => name)).toContain("check"), { timeout: 20_000 });
    // Nobody here has a gpu, so the run waits for a machine that does.
    await lab.until("run_film", "queued");
    await lab.work("studio", { workflows: [film], lanes: "gpu=1" });

    await lab.until("run_film", "waiting-human-review");
    await lab.review("run_film", { decision: "rewind", note: "More salt", rewindToStage: "draft" });
    await vi.waitFor(() => expect(lines(asked)).toHaveLength(2), { timeout: 20_000 });
    await lab.until("run_film", "waiting-human-review");
    await lab.review("run_film", { decision: "approved" });
    await lab.until("run_film", "passed");

    expect(lines(asked)[0]).toContain("Write with: Facts on tides");
    expect(lines(asked)[1]).toMatch(/First draft.*sent back.*More salt/);
    // Both shoots were paid for.
    expect((await lab.view("run_film")).cost_millicents).toBe(50);
    const { artifacts } = await readJson(
      fetch(`${lab.base}/v1/runs/run_film`),
      Schema.Struct({ artifacts: Schema.Array(Schema.Struct({ uri: Schema.String, sha256: Schema.String })) }),
    );
    const sha256 = createHash("sha256").update("Second draft").digest("hex");
    const { uri } = must(artifacts.find((artifact) => artifact.sha256 === sha256), "the second film");
    expect(await (await fetch(`${lab.base}/v1/artifacts/run_film/${uri.split("/").at(-1)}`)).text()).toBe("Second draft");
  }, 60_000);

  it("is carried on by another worker after its own was stopped, without repeating what was finished", async () => {
    const did = join(tempDir(), "did");
    const note = (word: string, waitMs = 0) => command(node(`fs.appendFileSync(process.argv[1],process.argv[2]+"\\n");setTimeout(()=>console.log(process.argv[2]),${waitMs})`, did, word));
    const relay = workflow("relay", { version: 1, input: Topic }, () =>
      Effect.gen(function* () {
        const first = yield* step("first", note("first"));
        const second = yield* step("second", note("second", 1_500));
        return `${first}+${second}`;
      }),
    );
    const lab = await factoryFor(relay);
    await lab.push("run_relay", { topic: "x" });
    const one = await lab.work("one", { workflows: [relay], lanes: "agent=1", shutdownGraceMs: 0 });
    await vi.waitFor(() => expect(lines(did)).toEqual(["first", "second"]), { timeout: 20_000 });
    await Effect.runPromise(Fiber.interrupt(one));
    expect((await lab.view("run_relay")).status).toBe("queued");
    await lab.work("two", { workflows: [relay], lanes: "agent=1" });
    await lab.until("run_relay", "passed");
    expect(lines(did)).toEqual(["first", "second", "second"]);
  }, 60_000);

  it("ends with the step's own words when a step fails for good", async () => {
    const broken = workflow("broken", { version: 1, input: Topic }, () => step("burn", command(node("console.error('no more ink');process.exit(3)"))));
    const lab = await factoryFor(broken);
    await lab.push("run_broken", { topic: "x" });
    await lab.work("one", { workflows: [broken], lanes: "agent=1" });
    await vi.waitFor(async () => expect((await lab.view("run_broken")).last_error).toContain("no more ink"), { timeout: 20_000 });
    expect((await lab.view("run_broken")).attempts).toBe(1);
  }, 60_000);
});
