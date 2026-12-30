/** A whole worker against a fake control plane, with the workflow engine replaced by what each test does. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { codeVersion } from "@factorify/config";
import { fakeMedia, memoryNotes } from "@factorify/media-core/testing";
import { step, StepContext, workflow } from "@factorify/sdk";
import { runWorkflow } from "@factorify/sdk/engine";
import { tempDir } from "@factorify/testing/testing";
import { Effect, Exit, Fiber, Logger, Schema } from "effect";
import { createWorker, makeWorker, type StartedWorker, type WorkerOptions } from "./create-worker";
import { mediaFromEnv } from "./media";
import { makeOwedSpendStore } from "./owed-spend";
import { type Answers, claimedRun, fakeControlPlane, fakeControlPlaneWith, fakeProgram, tea } from "./testing";

const workers: Array<Fiber.Fiber<never, { readonly message: string }>> = [];
afterEach(async () => {
  for (const worker of workers.splice(0)) await Effect.runPromise(Fiber.interrupt(worker));
});

type Engine = typeof runWorkflow;

interface Shift {
  readonly jobs?: ReadonlyArray<ReturnType<typeof claimedRun>>;
  readonly answers?: Answers;
  readonly options?: Partial<WorkerOptions>;
  /** What the engine does; it finishes the run by default. */
  readonly engine?: Engine;
}

/** Start a worker that is given these jobs, one with each claim. */
const shift = async ({ jobs = [], answers, options, engine }: Shift = {}) => {
  const cp = await fakeControlPlaneWith(jobs, (operation, body) => {
    const answer = answers?.(operation, body);
    if (answer) return answer;
    if (operation === "open-run") return { body: { workflow: { name: tea.name, version: tea.version }, title: "Tea", input: {}, arm: {}, passMark: 80, finished: [] } };
    if (operation === "start-step") return { body: { next: "run", runSpentMillicents: 0 } };
    if (operation === "finish-step") return { body: { next: "continue", outcome: { ok: true, value: null } } };
    return undefined;
  });
  let started: StartedWorker | undefined;
  const worker = Effect.runFork(
    makeWorker({
      url: cp.url,
      token: "secret",
      workflows: [tea],
      queues: { agent: 1, gpu: 1 },
      name: "Kitchen",
      hostSlug: "desk.local",
      pollIntervalMs: 20,
      heartbeatIntervalMs: 60_000,
      shutdownGraceMs: 50,
      onStarted: (each) => {
        started = each;
      },
      ...options,
    }, engine ?? (() => Effect.succeed({ end: "finished", status: "passed" }))).run(),
  );
  workers.push(worker);
  await vi.waitFor(() => expect(started ?? worker.pollUnsafe()).toBeDefined(), { timeout: 4_000 });
  return { cp, worker, started, stop: () => Effect.runPromise(Fiber.interrupt(worker)), until: (check: () => void) => vi.waitFor(check, { timeout: 4_000 }) };
};

/** One paid command in a step, as the engine would run it, and then whatever the test wants. */
const paidStep = (after: Effect.Effect<never>, name = "voice", command?: readonly [string, ...ReadonlyArray<string>]): Engine => (_, { journal, host }) =>
  Effect.gen(function* () {
    const run = yield* journal.open;
    yield* journal.startStep({ name, kind: "step" });
    const { runCommand } = yield* host
      .tools({ name, needs: [], run, runSpentMillicents: 0, feedback: undefined, notes: memoryNotes(), report: { addCost: () => Effect.void, setSession: () => Effect.void } })
      .pipe(Effect.orDie);
    yield* runCommand({ command: command ?? ["/bin/echo", '{"costMillicents":40,"providerId":"voice"}'] }).pipe(Effect.orDie);
    return yield* after;
  });

const completions = (cp: { readonly sent: (operation: string) => ReadonlyArray<Schema.Json> }) => cp.sent("complete");

describe("createWorker", () => {
  it("registers what it can do and works until it is stopped", async () => {
    const { cp, started, stop } = await shift({ options: { capabilities: ["editor", "gpu"] } });
    expect(started).toMatchObject({ workerId: "worker-desk-kitchen", workflows: ["tea@1"], queues: ["agent=1@provider", "gpu=1@gpu"], capabilities: ["editor"], warnings: [] });
    expect(cp.sent("register")).toMatchObject([
      { workerId: "worker-desk-kitchen", name: "Kitchen", capabilities: ["agent", "gpu", "editor"], maxConcurrency: 2, workflows: ["tea@1", "factorify-gepa@1"] },
    ]);
    expect(cp.calls.every(({ auth }) => auth === "Bearer secret")).toBe(true);
    await vi.waitFor(() => expect(cp.sent("claim")).toContainEqual(expect.objectContaining({ available: ["agent", "gpu", "editor"] })));
    expect(cp.sent("heartbeat")[0]).toMatchObject({
      load: {
        queues: [
          { name: "agent", resource: "provider", limit: 1, slots: 1, running: 0, waiting: 0 },
          { name: "gpu", resource: "gpu", limit: 1, slots: 1, running: 0, waiting: 0 },
        ],
      },
    });
    await stop();
    expect(cp.sent("deregister")).toHaveLength(1);
    const claims = cp.sent("claim").length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(cp.sent("claim")).toHaveLength(claims);
  });

  // @spec INV-WF-194
  it("surfaces control plane vertical warnings when registering", async () => {
    const drift = "verticals/town: the stored arm f-base of factory f (active) keeps its old settings (scriptwork)";
    const { started, stop } = await shift({
      answers: (operation) => (operation === "register" ? { body: { ok: true, workerId: "worker-desk-kitchen", warnings: [drift] } } : undefined),
    });
    expect(started?.warnings).toEqual([drift]);
    await stop();
  });

  // @spec INV-DISPATCH-050
  it("waits for its name after a crash, and says all along which process it is", async () => {
    let refusals = 0;
    const { cp, stop } = await shift({
      options: { heartbeatIntervalMs: 60 },
      answers: (operation) => {
        if (operation === "workers") return { body: { workers: [{ worker_id: "worker-desk-kitchen", last_heartbeat_at: "2026-07-01T00:00:00.000Z" }] } };
        // The process before it was heard of a moment ago, but is not there any more.
        if (operation === "register" && refusals < 3) {
          refusals += 1;
          return { status: 409, body: { error: "Another process is running" } };
        }
        return undefined;
      },
    });
    await vi.waitFor(() => expect(cp.sent("claim").length).toBeGreaterThan(0));
    await stop();
    expect(cp.sent("register")).toHaveLength(4);
    const sent = ["register", "heartbeat", "claim", "drain", "deregister"].flatMap((operation) => cp.sent(operation));
    const Named = Schema.Struct({ instanceId: Schema.String });
    expect(new Set(sent.map((body) => Schema.decodeUnknownSync(Named)(body).instanceId)).size).toBe(1);
  });

  // @spec INV-DISPATCH-050
  it.effect("does not start under the name of a worker that is there", () => Effect.gen(function* () {
    let beat = 0;
    const { cp, worker, started } = yield* Effect.promise(() => shift({
      options: { heartbeatIntervalMs: 60 },
      answers: (operation) => {
        if (operation === "register") return { status: 409, body: { error: "Another process is running. Give this one another name" } };
        if (operation !== "workers") return undefined;
        beat += 1;
        return { body: { workers: [{ worker_id: "worker-desk-kitchen", last_heartbeat_at: `2026-07-01T00:00:0${beat}.000Z` }] } };
      },
    }));
    expect(started).toBeUndefined();
    const { reason, message } = yield* Effect.flip(Fiber.join(worker));
    expect(reason).toBe("refused");
    expect(message).toContain("Give this one another name");
    expect(cp.sent("claim")).toEqual([]);
    expect(cp.sent("deregister")).toEqual([]);
  }));

  it("registers the version of the code it runs, also when it registers again", async () => {
    let forgotten = false;
    const { cp, stop, until } = await shift({
      options: { version: "1.4.0+0a1b2c3", heartbeatIntervalMs: 30 },
      answers: (operation) => {
        if (operation !== "heartbeat" || forgotten) return undefined;
        forgotten = true;
        return { status: 404, body: { error: "Worker not registered" } };
      },
    });
    await until(() => expect(cp.sent("register")).toMatchObject([{ version: "1.4.0+0a1b2c3" }, { version: "1.4.0+0a1b2c3" }]));
    await stop();
    const itself = await shift();
    expect(itself.cp.sent("register")).toMatchObject([{ version: codeVersion() }]);
    await itself.stop();
  });

  it("registers the providers of media it has a key for, and no others", async () => {
    const { cp, started, stop } = await shift({ options: { media: [...mediaFromEnv({ ELEVENLABS_API_KEY: "sk-secret" }), fakeMedia()] } });
    expect(started?.capabilities).toEqual(["media:elevenlabs", "media:fake"]);
    expect(cp.sent("register")).toMatchObject([{ capabilities: ["agent", "gpu", "media:elevenlabs", "media:fake"] }]);
    expect(JSON.stringify(cp.calls)).not.toContain("sk-secret");
    await stop();
    const without = await shift({});
    expect(without.started?.capabilities).toEqual([]);
    await without.stop();
  });

  it("says that it was already running when it registers an agent added since", async () => {
    let providers: ReadonlyArray<Schema.Json> = [];
    const { cp, stop, until } = await shift({
      answers: (operation) =>
        operation === "providers"
          ? { body: { providers } }
          : operation === "resolve"
            ? { body: { providerId: "router", authMode: "api_key", apiKey: "sk-router", baseUrl: "http://127.0.0.1:9" } }
            : undefined,
      options: { heartbeatIntervalMs: 30 },
    });
    providers = [{ providerId: "router", protocol: "openai-compat", enabled: true, binaryPath: null, updatedAt: "1" }];
    await until(() => expect(cp.sent("register")).toHaveLength(2));
    const [first, second] = cp.sent("register");
    expect(first).not.toHaveProperty("refresh");
    expect(second).toMatchObject({ capabilities: ["agent", "gpu", "agent:router"], refresh: true, version: codeVersion() });
    await stop();
  });

  // @spec INV-WF-036
  it("neither registers nor claims runs for an agent that is switched off, though it has a queue of its own, unless it is told that it has it", async () => {
    const answers = (operation: string) =>
      operation === "providers" ? { body: { providers: [{ providerId: "claude", protocol: "claude-agent-rpc", enabled: false, binaryPath: null, updatedAt: "1" }] } } : undefined;
    const queues = { agent: 1, "agent:claude": 1 };
    for (const [capabilities, offered] of [[[], ["agent"]], [["agent:claude"], ["agent", "agent:claude"]]] as const) {
      const { cp, stop, until } = await shift({ answers, options: { queues, capabilities } });
      expect(cp.sent("register")).toMatchObject([{ capabilities: offered }]);
      await until(() => expect(cp.sent("claim").at(-1)).toMatchObject({ available: offered }));
      await stop();
    }
  });

  // @spec INV-WF-025
  it.effect.each([
    ["the token is refused", { status: 401 }, {}, "token_refused"],
    ["the control plane does not take it", { status: 400, body: { error: "old worker" } }, {}, "refused"],
    ["two workflows share a name and version", undefined, { workflows: [tea, { ...tea }] }, "duplicate_workflow"],
    ["its queues make no sense", undefined, { queues: { agent: 0 } }, "invalid_queues"],
  ] as const)("does not start when %s", ([, answer, options, reason]) => Effect.gen(function* () {
    const { worker, cp } = yield* Effect.promise(() => shift({ answers: (operation) => (operation === "register" ? answer : undefined), options }));
    expect(Exit.findErrorOption(yield* Fiber.await(worker))).toMatchObject({ value: { reason } });
    expect(cp.sent("claim")).toHaveLength(0);
  }));

  // It is told apart from an address where nothing answers, which has another remedy.
  it.effect("does not start at an address where something else answers", () => Effect.gen(function* () {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("<html>")));
    const { reason, message } = yield* Effect.flip(createWorker({ url: "http://cp.test", workflows: [tea] }).run());
    expect(reason).toBe("refused");
    expect(message).toBe("The control plane at http://cp.test did not register this worker: workers.register: the answer is not JSON");
  }));

  // @spec INV-DISPATCH-105
  it.effect("says why it ended, unless whoever started it says so", () => Effect.gen(function* () {
    const said: Array<string> = [];
    const loggers = new Set([Logger.make(({ message }) => void said.push(String(message)))]);
    const options = { url: "http://cp.test", workflows: [tea], queues: { agent: 0 } };
    const { message } = yield* Effect.flip(createWorker(options).run().pipe(Effect.provideService(Logger.CurrentLoggers, loggers)));
    expect(said).toEqual([message]);
    yield* Effect.flip(createWorker({ ...options, onStarted: () => undefined }).run().pipe(Effect.provideService(Logger.CurrentLoggers, loggers)));
    expect(said).toHaveLength(1);
  }));

  // @spec INV-DISPATCH-075
  it.effect("ends by itself, as one that is stopped, when its control plane is newer than it can read", () => Effect.gen(function* () {
    const { cp, worker } = yield* Effect.promise(() => shift({
      options: { heartbeatIntervalMs: 100 },
      answers: (operation) => (operation === "claim" ? { body: { job: { ...claimedRun("run_a"), title: { en: "Tea" } } } } : undefined),
    }));
    const { reason, message } = yield* Effect.flip(Fiber.join(worker));
    expect(reason).toBe("outdated");
    expect(message).toContain(cp.url);
    expect(cp.sent("claim")).toHaveLength(1);
    expect(cp.sent("deregister")).toHaveLength(1);
  }));

  it("can be stopped while it is still looking for its control plane", async () => {
    const cp = await fakeControlPlane(() => ({ status: 503 }));
    const worker = Effect.runFork(createWorker({ url: cp.url, workflows: [tea] }).run());
    await vi.waitFor(() => expect(cp.sent("register").length).toBeGreaterThan(0));
    await Effect.runPromise(Fiber.interrupt(worker));
    expect(cp.sent("deregister")).toHaveLength(0);
  });
});

describe("a run of a typed workflow", () => {
  it("is given to the engine with its lease, and needs no report once the engine ended it", async () => {
    const seen: Array<string> = [];
    const { cp, until } = await shift({
      jobs: [claimedRun("run_a")],
      engine: ({ name, version }, { journal }) => {
        seen.push(`${name}@${version} ${journal.runId} ${journal.attempt}`);
        return Effect.as(journal.finish({ outcome: { ok: true, value: "done" } }), { end: "finished", status: "passed" });
      },
    });
    await until(() => expect(cp.sent("finish-run")).toHaveLength(1));
    await until(() => expect(cp.sent("claim").length).toBeGreaterThan(2));
    expect(seen).toEqual(["tea@1 run_a 2"]);
    expect(completions(cp)).toEqual([]);
  });

  it("leaves room to other runs, and the worker claims beside it", async () => {
    const running = new Set<string>();
    const { cp, until } = await shift({
      jobs: [claimedRun("run_a"), claimedRun("run_b")],
      engine: (_, { journal, host }) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* host.takeRoom(journal.runId === "run_a" ? ["gpu"] : [], { wait: false });
            running.add(journal.runId);
            return yield* Effect.never;
          }),
        ),
    });
    await until(() => expect([...running]).toEqual(["run_a", "run_b"]));
    expect(cp.sent("claim").slice(0, 2)).toMatchObject([
      { available: ["agent", "gpu"] },
      { available: ["agent"] },
    ]);
  });

  // @spec INV-WF-029
  it("is stopped when its cancellation is requested, and says so even when it spent nothing", async () => {
    let interrupted = false;
    const { cp, until } = await shift({
      jobs: [claimedRun("run_a")],
      answers: (operation) => (operation === "renew-lease" ? { body: { renewed: true, leaseTtlSec: 60, cancelRequested: true } } : undefined),
      engine: () =>
        Effect.onInterrupt(Effect.never, () =>
          Effect.sync(() => {
            interrupted = true;
          }),
        ),
    });
    await until(() => expect(completions(cp)).toMatchObject([{ runId: "run_a", attempt: 2, ok: false, errorSignature: "cancel_requested" }]));
    expect(interrupted).toBe(true);
  });

  it("is reported cancelled when the engine hears it from the journal", async () => {
    const { cp, until } = await shift({ jobs: [claimedRun("run_a")], engine: () => Effect.succeed({ end: "cancelled" }) });
    await until(() => expect(completions(cp)).toMatchObject([{ errorSignature: "cancel_requested" }]));
  });

  // @spec INV-DISPATCH-016
  it("is dropped when its lease has moved on, but what an unsaved step spent is reported", async () => {
    let paid = false;
    const { cp, until } = await shift({
      jobs: [claimedRun("run_a")],
      answers: (operation) =>
        operation === "renew-lease" ? { body: { renewed: !paid, leaseTtlSec: 0.2 } } : operation === "complete" ? { status: 409 } : undefined,
      engine: paidStep(
        Effect.andThen(
          Effect.sync(() => {
            paid = true;
          }),
          Effect.never,
        ),
      ),
    });
    await until(() =>
      expect(completions(cp)).toMatchObject([
        { runId: "run_a", attempt: 2, stageId: "voice", ok: false, retryable: true, costMillicents: 40, providerId: "voice", errorSignature: "lease_lost" },
      ]),
    );
  });

  it("is dropped without a report when the journal says the lease is lost", async () => {
    const { cp, until } = await shift({
      jobs: [claimedRun("run_a")],
      answers: (operation) => (operation === "open-run" ? { status: 409 } : undefined),
      engine: (_, { journal }) => Effect.as(journal.open, { end: "cancelled" }),
    });
    await until(() => expect(cp.sent("claim").length).toBeGreaterThan(2));
    expect(cp.sent("open-run")).toHaveLength(1);
    expect(completions(cp)).toEqual([]);
  });

  // @spec INV-DISPATCH-016
  it("is handed back when the worker stops: its programs end, and its spend is reported after the lease is released", async () => {
    const dir = tempDir();
    const program = fakeProgram(dir, "program", [
      `trap 'touch "${dir}/stopped"; exit 0' TERM`,
      `printf '{"costMillicents":15}'`,
      `touch "${dir}/up"`,
      "while :; do sleep 0.05; done",
    ]);
    const { cp, stop, until } = await shift({ jobs: [claimedRun("run_a")], engine: paidStep(Effect.never, "voice", [program]) });
    await until(() => expect(existsSync(join(dir, "up"))).toBe(true));
    await stop();
    expect(existsSync(join(dir, "stopped"))).toBe(true);
    const order = cp.calls.map(({ path }) => path.split("/").at(-1)).filter((operation) => operation === "deregister" || operation === "complete");
    expect(order).toEqual(["deregister", "complete"]);
    expect(completions(cp)).toMatchObject([{ stageId: "voice", costMillicents: 15, errorSignature: "worker_shutdown", retryable: true }]);
  });

  // @spec INV-DISPATCH-016
  it("reports what a step said it cost when the worker stops while the step is being saved", async () => {
    const billed = workflow("tea", { version: 1, input: Schema.Struct({}) }, () =>
      step("voice", Effect.as(Effect.flatMap(StepContext, ({ addCost }) => addCost({ millicents: 70, providerId: "voice" })), "said")),
    );
    const { cp, stop, until } = await shift({
      jobs: [claimedRun("run_a")],
      options: { workflows: [billed] },
      engine: runWorkflow,
      answers: (operation) => (operation === "finish-step" ? new Promise(() => undefined) : undefined),
    });
    await until(() => expect(cp.sent("finish-step")).toHaveLength(1));
    await stop();
    expect(completions(cp)).toMatchObject([{ stageId: "voice", costMillicents: 70, providerId: "voice", errorSignature: "worker_shutdown" }]);
  });

  // @spec INV-DISPATCH-016
  it("reports what each step had cost when the worker stops while two are at work", async () => {
    const paid: Array<string> = [];
    const paying = (name: string, millicents: number) =>
      step(name, Effect.flatMap(StepContext, ({ addCost }) => Effect.andThen(addCost({ millicents }), Effect.suspend(() => (paid.push(name), Effect.never)))));
    const both = workflow("tea", { version: 1, input: Schema.Struct({}) }, () => Effect.all([paying("voice", 70), paying("music", 30)], { concurrency: "unbounded" }));
    const { cp, stop, until } = await shift({ jobs: [claimedRun("run_a")], options: { workflows: [both] }, engine: runWorkflow });
    await until(() => expect(paid).toHaveLength(2));
    await stop();
    expect(completions(cp)).toMatchObject([
      { stageId: "voice", costMillicents: 70, errorSignature: "worker_shutdown" },
      { stageId: "music", costMillicents: 30, errorSignature: "worker_shutdown" },
    ]);
  });

  // @spec INV-DISPATCH-016, INV-WF-040
  it("tells what a worker that was killed still owed when it starts again, and tells it once", async () => {
    const answers: Answers = (operation) => (operation === "stop-step" ? { body: { recorded: true } } : undefined);
    const killed = await shift({ jobs: [claimedRun("run_a")], engine: paidStep(Effect.never), answers });
    await killed.until(() => expect(killed.cp.sent("start-step")).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 200));
    // Nothing of the first worker's end is seen by the second, as after SIGKILL.
    const again = await shift({ options: { url: killed.cp.url } });
    await again.until(() => expect(killed.cp.sent("stop-step")).toEqual([{ runId: "run_a", attempt: 2, name: "voice", costMillicents: 40, providerId: "voice" }]));
    // Stopped before it has noted that it was heard, it would tell it again; the control plane counts it once.
    const told = makeOwedSpendStore(killed.cp.url, again.started?.workerId ?? "");
    await again.until(() => expect(told.kept()).toEqual([]));
    await again.stop();
    await (await shift({ options: { url: killed.cp.url } })).stop();
    expect(killed.cp.sent("stop-step")).toHaveLength(1);
  });

  it("does not report again what a saved step spent", async () => {
    const { cp, until } = await shift({
      jobs: [claimedRun("run_a")],
      engine: (workflow, machine) =>
        Effect.andThen(
          Effect.raceFirst(paidStep(Effect.never)(workflow, machine), Effect.sleep("300 millis")).pipe(Effect.ignore),
          machine.journal
            .finishStep({ name: "voice", kind: "step", outcome: { ok: true, value: 1 }, durationMs: 1, costMillicents: 40 })
            .pipe(Effect.as({ end: "released" as const, reason: "waiting" as const, status: "waiting" })),
        ),
    });
    await until(() => expect(cp.sent("finish-step")).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(completions(cp)).toEqual([]);
  });

  it.each([
    ["the control plane refuses the journal", () => Effect.void, { status: 400 }, { errorSignature: "journal_refused" }],
    ["the engine breaks", () => Effect.die(new Error("Two things are named draft")), undefined, { errorSignature: "worker_defect", errorMessage: "Error: Two things are named draft" }],
  ])("fails with the reason when %s", async (_, before, opening, expected) => {
    const { cp, until } = await shift({
      jobs: [claimedRun("run_a")],
      answers: (operation) => (operation === "open-run" ? opening : undefined),
      engine: (_workflow, { journal }) => Effect.andThen(before(), Effect.as(journal.open, { end: "cancelled" as const })),
    });
    await until(() => expect(completions(cp)).toMatchObject([{ ok: false, ...expected }]));
    expect(completions(cp)).not.toMatchObject([{ retryable: true }]);
  });

  it("goes back on the queue when this worker does not have the workflow", async () => {
    const { cp, until } = await shift({ jobs: [claimedRun("run_a", { name: "coffee", version: 1 })] });
    await until(() => expect(completions(cp)).toMatchObject([{ errorSignature: "workflow_not_loaded", retryable: true }]));
  });
});
