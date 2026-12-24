/** What the worker's tests share: programs and control planes that stand in for real ones, and a real control plane with real workers. */
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { boot, readJson } from "@factorify/control-plane/testing";
import { type Agent, type AnyWorkflow, ArtifactSchema, type Improve, type RewardFormula, type RubricCriterion, workflow, type WorkflowRef } from "@factorify/sdk";
import { type WorkflowRegistry, workflowRegistry } from "@factorify/sdk/engine";
import type { SupervisorSettings } from "@factorify/sdk/factory-settings";
import { fakeClaude as putClaude } from "@factorify/provider-testing";
import { type fakeR2Config, interceptFetch, must, parseJson, serve, tempDir } from "@factorify/testing/testing";
import { Effect, Exit, Fiber, Schedule, Schema, Scope } from "effect";
import { expect, onTestFinished, vi } from "vitest";
import type { ClaimedRun } from "./client";
import { createWorker, type WorkerOptions } from "./create-worker";

export const WORKER_TOKEN = "worker-token";

const RUNS_THE_SCRIPT_BESIDE_IT = fileURLToPath(new URL("./fake-program.sh", import.meta.url));

/**
 * Put a program called `name` in `folder` that carries out these lines of sh, and answer with its path.
 * macOS examines every new executable file before it first runs, which takes seconds on a busy machine.
 * So the executable is always the same file, and only the script it reads is new. Use this again to change
 * a program: writing to its path would write through the link, to the file every fake program shares.
 */
export const fakeProgram = (folder: string, name: string, lines: ReadonlyArray<string>): string => {
  const path = join(folder, name);
  writeFileSync(`${path}.sh`, lines.join("\n"));
  rmSync(path, { force: true });
  symlinkSync(RUNS_THE_SCRIPT_BESIDE_IT, path);
  return path;
};

export const tea = workflow("tea", { version: 1, input: Schema.Struct({}) }, () => Effect.succeed("done"));

/** What a worker with these workflows has, until the test is over. */
export const registryWith = (...workflows: ReadonlyArray<AnyWorkflow>): Promise<WorkflowRegistry> => {
  const scope = Scope.makeUnsafe();
  onTestFinished(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  return Effect.runPromise(Scope.provide(workflowRegistry(workflows), scope));
};

/** A claimed run of a workflow, as the control plane hands it over. */
export const claimedRun = (id: string, workflow: WorkflowRef = tea): ClaimedRun => ({
  id,
  factory_id: "lab",
  queue_id: "default",
  arm_id: "a",
  title: id,
  current_stage: "tea",
  manifest_json: JSON.stringify({ workflow }),
  attempts: 2,
  status: "running",
  priority: "normal",
  input_sha256: "",
  timeline_ast_json: null,
  leased_by_worker: "w1",
  lease_expires_at: null,
  rubric_score: null,
  blocker_count: null,
  human_verdict: null,
  final_artifact_uri: null,
  final_artifact_sha256: null,
  cost_millicents: 0,
  last_error: null,
  created_at: "2026-12-21T07:00:00Z",
  updated_at: "2026-12-21T07:00:00Z",
  published_at: null,
  parent_run_id: null,
  parent_stage_id: null,
  root_run_id: id,
  depth: 0,
  not_before: null,
  parent_close_policy: null,
  execution_timeout_sec: null,
});

export interface FakeAnswer {
  readonly status?: number;
  readonly body?: Schema.JsonObject;
}

export type Answers = (operation: string, body: Schema.Json) => FakeAnswer | undefined | Promise<FakeAnswer>;

interface FakeCall {
  readonly path: string;
  readonly auth: string | undefined;
  readonly body: Schema.Json;
}

/**
 * A fake control plane, closed with the test. `answers` is asked first, by the last part of the path; what it leaves
 * out gets a plain yes, and an answer may leave out what is as usual. An answer may take its time, or never come.
 */
export const fakeControlPlane = async (answers: Answers = () => undefined) => {
  const calls: Array<FakeCall> = [];
  const usual: Readonly<Record<string, Schema.JsonObject>> = {
    claim: { job: null },
    "renew-lease": { renewed: true, leaseTtlSec: 60, leaseExpiresAt: null, cancelRequested: false },
    resolve: { providerId: "claude", authMode: "oauth" },
  };
  const url = await serve((req, res) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString();
      const path = (req.url ?? "").split("?")[0] ?? "";
      const body = text ? parseJson(text) : null;
      calls.push({ path, auth: req.headers.authorization, body });
      const operation = path.split("/").at(-1) ?? "";
      void Promise.resolve(answers(operation, body)).then((answer = {}) => {
        res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, ...usual[operation], ...answer.body }));
      });
    });
  });
  return { url, calls, sent: (operation: string) => calls.filter(({ path }) => path.endsWith(`/${operation}`)).map(({ body }) => body) };
};

/** A fake control plane that gives out these runs, one with each claim, and lets every run finish. */
export const fakeControlPlaneWith = (jobs: ReadonlyArray<ClaimedRun>, answers: Answers = () => undefined) => {
  const queue = [...jobs];
  return fakeControlPlane((operation, body) => {
    const answer = answers(operation, body);
    if (answer) return answer;
    if (operation === "claim") return { body: { job: queue.shift() ?? null } };
    return operation === "finish-run" ? { body: { status: "passed" } } : undefined;
  });
};

/** What the control plane says about how an agent signs in, asked each time that a worker asks. */
export const fakeCredential = (credential: () => object): void =>
  interceptFetch((url) => (url.endsWith("/credentials/resolve") ? Response.json(credential()) : undefined));

/** A command that runs this JavaScript. */
export const node = (body: string, ...args: ReadonlyArray<string>) => [process.execPath, "-e", `const fs=require("node:fs");${body}`, ...args] as const;
/** The lines of a file, none when it is not there yet or a program has only just opened it. */
export const linesOf = (file: string): ReadonlyArray<string> => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "") : []);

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
const Diagnosis = Schema.Struct({ findings: Schema.Array(Schema.Struct({ text: Schema.String })) });
const Approvals = Schema.Struct({ approvals: Schema.Array(Schema.Struct({ id: Schema.String, run_id: Schema.String })) });

interface LabFactory {
  readonly id: string;
  readonly workflow: WorkflowRef;
  readonly previousWorkflows?: ReadonlyArray<WorkflowRef>;
  readonly approvalMode?: "needs_human_approve" | "auto_approve";
  readonly autoApproveMinScore?: number;
  readonly agents?: ReadonlyArray<Agent>;
  readonly improve?: Improve;
  readonly reward?: RewardFormula;
  readonly supervisor?: SupervisorSettings;
  readonly unit?: { readonly name: string };
  /** Of the rubric that all the factories of a plugin share. */
  readonly criteria?: ReadonlyArray<RubricCriterion>;
}

type RunningWorker = Fiber.Fiber<never, { readonly message: string }>;

/** A folder of verticals with one plugin: these factories, which pass from a score of 80. */
export const pluginOf = (...factories: ReadonlyArray<LabFactory>): string => {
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

/** A control plane with these verticals. A `dir` used before is one that starts again on the same database, and a `port` at the same address. */
export const openLab = async (verticalsDir: string, options: { readonly dir?: string; readonly port?: number; readonly config?: string; readonly r2Config?: typeof fakeR2Config } = {}) => {
  const dir = options.dir ?? tempDir();
  // Tries again at once, not after 30 seconds, unless the test is about that.
  writeFileSync(join(dir, "config.toml"), options.config ?? "[retry]\ninitial_interval_sec = 0\n");
  const { srv, base, close, sweep, moveFiles } = await boot({ dir, verticalsDir, workerBearerToken: WORKER_TOKEN, port: options.port ?? 0, ...(options.r2Config ? { r2Config: options.r2Config } : {}) });
  /** What the control plane does by itself every few seconds: ring timers and take back lapsed leases. */
  const sweeping = Effect.runFork(Effect.repeat(sweep, Schedule.spaced("100 millis")));
  const stopSweeping = () => Effect.runPromise(Fiber.interrupt(sweeping));
  onTestFinished(stopSweeping);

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
    /** What its diagnosis says, one finding to a line. */
    diagnosis: async (runId: string) => (await readJson(fetch(`${base}/v1/runs/${runId}/diagnosis`), Diagnosis)).findings.map(({ text }) => text).join("\n"),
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
    work: (name: string, more: Pick<WorkerOptions, "workflows" | "queues"> & Partial<WorkerOptions>) =>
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
        onTestFinished(() => Effect.runPromise(Fiber.interrupt(worker)));
        worker.addObserver((exit) => reject(new Error(`The worker ended: ${JSON.stringify(exit)}`)));
      }),
  };
};

/**
 * A `claude` first on PATH. `answer` is the body of a function of `asked`, the question, and `n`, how
 * many were asked before it. Answers with the file that keeps every question, each as a line of JSON.
 */
export const fakeClaude = (answer: string): string => {
  const bin = tempDir();
  const asked = join(bin, "asked");
  const program = `
const fs = require("node:fs");
const asked = fs.readFileSync(0, "utf8");
const file = ${JSON.stringify(asked)};
const n = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\\n").length : 0;
fs.appendFileSync(file, JSON.stringify(asked) + "\\n");
const answer = async (asked, n) => { ${answer} };
answer(asked, n).then((result) => console.log(JSON.stringify({ type: "result", session_id: "native-" + process.pid, result })));
`;
  writeFileSync(join(bin, "answer.cjs"), program);
  putClaude(bin, [`exec '${process.execPath}' '${join(bin, "answer.cjs")}'`]);
  vi.stubEnv("PATH", `${bin}:${process.env["PATH"] ?? ""}`);
  return asked;
};
