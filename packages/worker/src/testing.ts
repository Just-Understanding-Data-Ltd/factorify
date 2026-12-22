/** Typed workflows from the queue to the finished file: a real control plane, real workers, and small programs for the rest. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readJson, testServers } from "@factorify/control-plane/test-http";
import { type Agent, ArtifactSchema, type Improve, type RubricCriterion, type WorkflowRef } from "@tx-agent-kit/sdk";
import type { fakeR2Config } from "@tx-agent-kit/testing/testing";
import { Effect, Fiber, Schedule, Schema } from "effect";
import { must } from "@tx-agent-kit/testing/testing";
import { afterEach, expect, vi } from "vitest";
import { createWorker, type WorkerOptions } from "./create-worker";
import { fakeProgram } from "./test-support";

export const WORKER_TOKEN = "worker-token";

/** A command that runs this JavaScript. */
export const node = (body: string, ...args: ReadonlyArray<string>) => [process.execPath, "-e", `const fs=require("node:fs");${body}`, ...args] as const;
export const linesOf = (file: string): ReadonlyArray<string> => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);

const RunView = Schema.Struct({
  run: Schema.Struct({
    status: Schema.String,
    attempts: Schema.Number,
    cost_millicents: Schema.Number,
    last_error: Schema.NullOr(Schema.String),
    leased_by_worker: Schema.NullOr(Schema.String),
  }),
});
const RunFiles = Schema.Struct({ artifacts: Schema.Array(Schema.Struct({ uri: Schema.String, sha256: Schema.String })) });
const Entries = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.String,
      attempt: Schema.Number,
      workerId: Schema.NullOr(Schema.String),
      costMillicents: Schema.NullOr(Schema.Number),
      score: Schema.NullOr(Schema.Number),
      startedAt: Schema.String,
      finishedAt: Schema.NullOr(Schema.String),
      artifact: Schema.NullOr(ArtifactSchema),
      agents: Schema.optional(Schema.Json),
      outcome: Schema.NullOr(Schema.Struct({ ok: Schema.Boolean, value: Schema.optional(Schema.Json) })),
    }),
  ),
});
const Approvals = Schema.Struct({ approvals: Schema.Array(Schema.Struct({ id: Schema.String, run_id: Schema.String })) });

export interface LabFactory {
  readonly id: string;
  readonly workflow: WorkflowRef;
  readonly previousWorkflows?: ReadonlyArray<WorkflowRef>;
  readonly approvalMode?: "needs_human_approve" | "auto_approve";
  readonly autoApproveMinScore?: number;
  readonly agents?: ReadonlyArray<Agent>;
  readonly improve?: Improve;
  /** Of the rubric that all the factories of a plugin share. */
  readonly criteria?: ReadonlyArray<RubricCriterion>;
}

type RunningWorker = Fiber.Fiber<never, { readonly message: string }>;

/** Control planes and workers for one test at a time, stopped and removed after it. */
export const e2e = () => {
  const { boot, tempDir } = testServers();
  const stopping: Array<() => Promise<void>> = [];
  // Vitest runs this before the hook that closes the control planes.
  afterEach(async () => {
    await Promise.all(stopping.splice(0).map((stop) => stop()));
    vi.unstubAllEnvs();
  });

  /** A folder of verticals with one plugin: these factories, which pass from a score of 80. */
  const pluginOf = (...factories: ReadonlyArray<LabFactory>): string => {
    const folder = tempDir();
    mkdirSync(join(folder, "lab"));
    const plugin = {
      id: "lab",
      name: "Lab",
      version: "1",
      rubrics: [{ id: "rb", name: "R", version: "1", passThreshold: 80, criteriaJson: JSON.stringify(factories.flatMap(({ criteria = [] }) => criteria)) }],
      factories: factories.map(({ workflow: { name, version }, ...factory }) => ({
        name: factory.id,
        version: "1",
        outputType: "text/markdown",
        defaultRubricId: "rb",
        approvalMode: "needs_human_approve",
        ...factory,
        workflow: { name, version },
      })),
      arms: [],
    };
    writeFileSync(join(folder, "lab", "index.mjs"), `export const plugin = ${JSON.stringify(plugin)};`);
    return folder;
  };

  /** A control plane with these verticals. A `dir` used before is one that starts again on the same database. */
  const openLab = async (verticalsDir: string, options: { readonly dir?: string; readonly config?: string; readonly r2Config?: typeof fakeR2Config } = {}) => {
    const dir = options.dir ?? tempDir();
    // Tries again at once, not after 30 seconds, unless the test is about that.
    writeFileSync(join(dir, "config.toml"), options.config ?? "[retry]\ninitial_interval_sec = 0\n");
    const { srv, base, close, sweep, moveFiles } = await boot({ dir, verticalsDir, workerBearerToken: WORKER_TOKEN, ...(options.r2Config ? { r2Config: options.r2Config } : {}) });
    /** What the control plane does by itself every few seconds: ring timers and take back lapsed leases. */
    const sweeping = Effect.runFork(Effect.repeat(sweep, Schedule.spaced("100 millis")));
    const stopSweeping = () => Effect.runPromise(Fiber.interrupt(sweeping));
    stopping.push(stopSweeping);

    const post = async (path: string, body: object) => {
      const response = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
    };
    const view = async (runId: string) => (await readJson(fetch(`${base}/v1/runs/${runId}`), RunView)).run;
    const entries = async (runId: string) => (await readJson(fetch(`${base}/v1/runs/${runId}/entries`), Entries)).entries;
    return {
      base,
      dir,
      close: async () => {
        await stopSweeping();
        await close();
      },
      post,
      view,
      entries,
      /** `name: status` of each entry, in the order they started. */
      journal: async (runId: string) => (await entries(runId)).map(({ name, status }) => `${name}: ${status}`),
      /** The entry of that name that still counts. */
      entry: async (runId: string, name: string) =>
        must((await entries(runId)).find((each) => each.name === name && each.status !== "forgotten"), `an entry ${name}`),
      push: (factoryId: string, runId: string, input: Schema.JsonObject = {}, title = runId) =>
        post("/v1/queues/default/push", { factoryId, items: [{ runId, title, payloadJson: JSON.stringify(input) }] }),
      until: (runId: string, status: string) =>
        vi.waitFor(async () => expect(await view(runId)).toMatchObject({ status }), { timeout: 20_000, interval: 50 }),
      signal: (runId: string, signalName: string, payload: Schema.Json) =>
        post(`/v1/runs/${runId}/signals`, { signalName, payloadJson: JSON.stringify(payload) }),
      review: async (runId: string, answer: object) => {
        const { approvals } = await readJson(fetch(`${base}/v1/approvals`), Approvals);
        const { id } = must(approvals.find(({ run_id }) => run_id === runId), "an approval");
        await post(`/v1/approvals/${id}/resolve`, { reviewer: "sam", ...answer });
      },
      /** What the published file with this checksum holds, as anyone would download it. */
      download: async (runId: string, sha256: string) => {
        const { artifacts } = await readJson(fetch(`${base}/v1/runs/${runId}`), RunFiles);
        const { uri } = must(artifacts.find((artifact) => artifact.sha256 === sha256), "the published file");
        return (await fetch(`${base}/v1/artifacts/${runId}/${uri.split("/").at(-1)}`)).text();
      },
      moveFiles,
      /** The run's lease has run out, as when its worker has said nothing for longer than the lease lasts. */
      lapse: async (runId: string) => {
        srv.db.raw.prepare(`UPDATE factory_runs SET lease_expires_at = ? WHERE id = ?`).run(new Date(Date.now() - 1).toISOString(), runId);
        await Effect.runPromise(sweep);
      },
      /** Start a worker, and answer once it takes work. */
      work: (name: string, more: Pick<WorkerOptions, "workflows" | "lanes"> & Partial<WorkerOptions>) =>
        new Promise<RunningWorker>((resolve, reject) => {
          const worker = Effect.runFork(
            createWorker({
              url: base,
              token: WORKER_TOKEN,
              name,
              pollIntervalMs: 50,
              heartbeatIntervalMs: 500,
              leaseRenewIntervalMs: 200,
              onStarted: () => resolve(worker),
              ...more,
            }).run(),
          );
          stopping.push(() => Effect.runPromise(Fiber.interrupt(worker)));
          worker.addObserver((exit) => reject(new Error(`The worker ended: ${JSON.stringify(exit)}`)));
        }),
    };
  };

  /**
   * A `claude` first on PATH. `answer` is the body of a function of `asked`, the question, and `n`, how
   * many were asked before it. Answers with the file that keeps every question, each as a line of JSON.
   */
  const fakeClaude = (answer: string): string => {
    const bin = tempDir();
    const asked = join(bin, "asked");
    const program = `
const fs = require("node:fs");
// It is not signed in and lists no models. Neither is a question.
if (process.argv[2] === "auth" || process.argv.includes("--input-format")) process.exit(1);
const asked = fs.readFileSync(0, "utf8");
const file = ${JSON.stringify(asked)};
const n = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\\n").length : 0;
fs.appendFileSync(file, JSON.stringify(asked) + "\\n");
const answer = async (asked, n) => { ${answer} };
answer(asked, n).then((result) => console.log(JSON.stringify({ type: "result", session_id: "native-" + process.pid, result })));
`;
    writeFileSync(join(bin, "claude.cjs"), program);
    fakeProgram(bin, "claude", [`exec '${process.execPath}' '${join(bin, "claude.cjs")}' "$@"`]);
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
    return asked;
  };

  return { tempDir, pluginOf, openLab, fakeClaude };
};
