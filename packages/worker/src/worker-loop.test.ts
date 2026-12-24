/** The claim loop against a control plane that goes away, refuses and changes its mind. */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workerQueue } from "@factorify/application/control-plane/worker";
import { memoryNotes } from "@factorify/media-core/testing";
import { fakeClaude as putClaude } from "@factorify/provider-testing";
import type { StepError } from "@factorify/sdk";
import { runWorkflow, workflowRegistry } from "@factorify/sdk/engine";
import { interceptFetch, isAlive, tempDir } from "@factorify/testing/testing";
import { Effect, Logger } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeControlPlaneClient } from "./client";
import { machineFolder } from "./machine-share";
import { makeOwedSpendStore } from "./owed-spend";
import { type Answers, claimedRun, type FakeAnswer, fakeControlPlaneWith, fakeProgram, linesOf, tea } from "./testing";
import { startWorker, type WorkerLoopOptions } from "./worker-loop";

const stopping: Array<() => Promise<void>> = [];
const strays: Array<number> = [];
afterEach(async () => {
  for (const stop of stopping.splice(0)) await stop();
  for (const pid of strays.splice(0)) {
    if (isAlive(pid)) process.kill(-pid, "SIGKILL");
  }
});

type Engine = typeof runWorkflow;

interface Shift {
  readonly jobs: ReadonlyArray<ReturnType<typeof claimedRun>>;
  readonly engine: Engine;
  readonly answers?: Answers;
  readonly options?: Partial<WorkerLoopOptions>;
}

/** A worker given these jobs, one with each claim. An operator's message waits for the step "tea" of every run. */
const shift = async ({ jobs, engine, answers, options }: Shift) => {
  const cp = await fakeControlPlaneWith(jobs, (operation, body) => {
    const answer = answers?.(operation, body);
    if (answer) return answer;
    // Without a body it is a question, and not a report.
    if (operation === "sessions" && body === null) return { body: { sessions: [] } };
    if (operation === "messages" && body === null) {
      const waiting = {
        id: "msg_1", session_id: "s1", run_id: "run_a", stage_id: "tea", turn_index: 1, role: "user", mode: "normal",
        content_text: "Do it", attachments_json: "[]", metadata_json: "{}", created_at: "2026-12-21T07:00:00Z",
      };
      return { body: { runId: "run_a", messages: [waiting] } };
    }
    return undefined;
  });
  const client = makeControlPlaneClient({ baseUrl: cp.url, bearerToken: "t", workerId: "w1" });
  const told: Array<string> = [];
  const worker = await Effect.runPromise(
    startWorker({
      client,
      register: client.register({ hostSlug: "studio", name: "Studio", capabilities: ["agent", "agent:claude"] }),
      controlPlaneUrl: cp.url,
      workerId: "w1",
      hostSlug: "studio",
      queues: [workerQueue("agent", 1)],
      capabilities: ["agent:claude"],
      workflows: await Effect.runPromise(workflowRegistry([tea])),
      runWorkflow: engine,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 60_000,
      shutdownGraceMs: 200,
      runtime: {},
      ...options,
    }).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => void told.push(String(message)))]))),
  );
  let over: string | undefined;
  Effect.runFork(Effect.map(worker.over, (why) => (over = why)));
  let stopped: Promise<void> | undefined;
  const stop = () => (stopped ??= Effect.runPromise(worker.stop()));
  stopping.push(stop);
  return { cp, stop, told, over: () => over, operations: () => cp.calls.map(({ path }) => path.split("/").at(-1)) };
};

const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 20 });

const finished: Engine = (_, { journal }) => Effect.as(journal.finish({ outcome: { ok: true, value: "done" } }), { end: "finished", status: "passed" });
const putDown: Engine = () => Effect.succeed({ end: "released", reason: "waiting", status: "waiting" });
const breaks: Engine = () => Effect.die(new Error("ENOSPC: no space left on device, write"));
/** The tools of a step "tea". */
const toolsOf = ({ host }: Parameters<Engine>[1]) =>
  host.tools({
    name: "tea",
    needs: [],
    run: { workflow: tea, title: "Tea", input: {}, arm: {}, passMark: 80, finished: [] },
    runSpentMillicents: 0,
    feedback: undefined,
    notes: memoryNotes(),
    report: { addCost: () => Effect.void, setSession: () => Effect.void },
  });
/** The step "tea" asks an agent, and the run ends with its answer. */
const asksAnAgent: Engine = (flow, machine) =>
  Effect.gen(function* () {
    const { askAgent } = yield* toolsOf(machine);
    yield* askAgent({ instanceId: "claude", prompt: "Make tea" });
    return yield* finished(flow, machine);
  }).pipe(Effect.catchTag("StepError", Effect.die));

/** A `claude` that writes its process id to `pid`, then carries out these lines. */
const fakeClaude = (...lines: ReadonlyArray<string>) => {
  const dir = tempDir();
  const pidFile = join(dir, "pid");
  putClaude(dir, [`echo $$ > '${pidFile}'`, ...lines]);
  vi.stubEnv("PATH", `${dir}:${process.env["PATH"] ?? ""}`);
  return {
    dir,
    isUp: () => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "",
    pid: () => {
      const pid = Number(readFileSync(pidFile, "utf8"));
      strays.push(pid);
      return pid;
    },
  };
};

describe("stopping a worker", () => {
  // Agent CLIs run in their own process group. stop() aborted them (SIGTERM) and returned at
  // once, and the process then exited, so the SIGKILL escalation never fired and a CLI that
  // ignored SIGTERM was left running with no worker.
  it("does not end before an aborted agent CLI has been killed", async () => {
    const claude = fakeClaude("trap '' TERM", "cat > /dev/null", "sleep 60");
    const { stop } = await shift({ jobs: [claimedRun("run_a")], engine: asksAnAgent });
    await until(() => expect(claude.isUp()).toBe(true));
    const pid = claude.pid();
    await stop();
    expect(isAlive(pid)).toBe(false);
  }, 30_000);

  // Deregistering gives the run to another worker, so nothing of it may still run here by then.
  // @spec INV-DISPATCH-014
  it("lets go of a run only after its agent CLI has ended", async () => {
    const claude = fakeClaude("trap 'sleep 1; exit 0' TERM", "cat > /dev/null", "sleep 60 & wait");
    const atDeregister: Array<boolean> = [];
    const { stop } = await shift({
      jobs: [claimedRun("run_a")],
      engine: asksAnAgent,
      answers: (operation) => {
        if (operation === "deregister") atDeregister.push(isAlive(claude.pid()));
        return undefined;
      },
    });
    await until(() => expect(claude.isUp()).toBe(true));
    await stop();
    expect(atDeregister).toEqual([false]);
  }, 30_000);

  // It began steps until its time to stop was over, and then cut them off: what they had paid for was paid for again.
  // @spec INV-DISPATCH-114
  it("begins no other step of the runs it holds, and lets go of those that wait for room", async () => {
    let isAtWork = false;
    const rooms: Array<string> = [];
    const { stop } = await shift({
      jobs: [claimedRun("run_a")],
      engine: (_, { host }) => {
        const ask = (needs: ReadonlyArray<string>, wait: boolean) => Effect.scoped(Effect.map(host.takeRoom(needs, { wait }), (room) => void rooms.push(room)));
        return Effect.gen(function* () {
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* host.takeRoom(["agent"], { wait: false });
              isAtWork = true;
              yield* ask(["agent"], true);
            }),
          );
          yield* ask(["agent"], false);
          yield* ask([], false);
          return { end: "released", reason: "elsewhere", status: "queued" };
        });
      },
      options: { shutdownGraceMs: 2_000 },
    });
    await until(() => expect(isAtWork).toBe(true));
    expect(rooms).toEqual([]);
    await stop();
    expect(rooms).toEqual(["elsewhere", "elsewhere", "elsewhere"]);
  }, 30_000);

  it("registers again when the control plane has forgotten it, but not after another failure or its own end", async () => {
    const statuses = [200, 503, 404];
    let beats = 0;
    let answerLast: (given: FakeAnswer) => void = () => undefined;
    const { cp, stop, operations } = await shift({
      jobs: [],
      engine: finished,
      answers: (operation) => {
        if (operation === "deregister") answerLast({ status: 404 });
        if (operation !== "heartbeat") return undefined;
        const status = statuses[beats];
        beats += 1;
        return status === undefined ? new Promise((resolve) => (answerLast = resolve)) : { status };
      },
      options: { heartbeatIntervalMs: 30 },
    });
    await until(() => expect(beats).toBe(4));
    // At the start and after the 404, not after the 503.
    expect(cp.sent("register")).toHaveLength(2);
    await stop();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(operations().slice(operations().lastIndexOf("deregister"))).not.toContain("register");
  }, 30_000);

  it("claims no other run before the first has taken its room", async () => {
    const { cp } = await shift({
      jobs: [claimedRun("run_a"), claimedRun("run_b"), claimedRun("run_c")],
      // It takes none for now, so how much room it leaves is not known yet.
      engine: () => Effect.never,
      options: { queues: [workerQueue("agent", 3)], pollIntervalMs: 10 },
    });
    await until(() => expect(cp.sent("claim")).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(cp.sent("claim")).toHaveLength(1);
  }, 30_000);

  // stop() awaited drain() (a 15 s request timeout) before the grace period and the abort, and
  // deregister had the same timeout, so with the control plane unreachable the abort landed at
  // about 15 s and stop() ran past launchd's 20 s SIGKILL, leaving detached agent CLIs behind.
  // @spec INV-DISPATCH-014
  it("aborts agent CLIs within the grace period and ends inside launchd's budget when the control plane is out of reach", async () => {
    const claude = fakeClaude(`trap 'exit 143' TERM`, "cat > /dev/null", "sleep 60 & wait");
    let reachable = true;
    const { stop } = await shift({
      jobs: [claimedRun("run_a")],
      engine: asksAnAgent,
      answers: () => (reachable ? undefined : new Promise(() => undefined)),
    });
    await until(() => expect(claude.isUp()).toBe(true));
    const pid = claude.pid();
    reachable = false;
    const started = Date.now();
    const ending = stop();
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 3_000 });
    await ending;
    expect(Date.now() - started).toBeLessThan(19_000);
  }, 60_000);

  // pollOnce checked draining only before the claim. A claim that returned after stop() began
  // started its job anyway, with an abort controller that stop() had already swept.
  // @spec INV-DISPATCH-015
  it("does not start a run whose claim is answered after it began", async () => {
    const ran: Array<string> = [];
    let claims = 0;
    let answer: (given: FakeAnswer) => void = () => undefined;
    const { cp, stop, operations } = await shift({
      jobs: [],
      engine: (_, { journal }) => {
        ran.push(journal.runId);
        return Effect.succeed({ end: "finished", status: "passed" });
      },
      answers: (operation) =>
        operation === "claim" && (claims += 1) === 1
          ? new Promise((resolve) => {
              answer = resolve;
            })
          : undefined,
      options: { shutdownGraceMs: 1_000 },
    });
    await until(() => expect(cp.sent("claim")).toHaveLength(1));
    const ending = stop();
    await until(() => expect(operations()).toContain("drain"));
    answer({ body: { job: claimedRun("run_late") } });
    await ending;
    expect(ran).toEqual([]);
    expect(operations()).not.toContain("renew-lease");
    expect(operations().at(-1)).toBe("deregister");
  }, 30_000);
});

describe("a run whose next step finds no room", () => {
  // @spec INV-WF-062, INV-WF-064
  it("is not claimed again and again while each of the queues it needs has room, but not all of them together", async () => {
    // More memory than any machine has: a task that takes it fits beside no other, and alone it may always run.
    const queues = [workerQueue("huge", { slots: 1, resource: "provider", memoryGb: 1e6 }), workerQueue("render", { slots: 3, memoryGb: 0.001 })];
    const needs = ["huge", "render"];
    let handedOut = 0;
    const { cp } = await shift({
      jobs: [claimedRun("run_render")],
      engine: (_, { host, journal }) =>
        Effect.scoped(
          Effect.gen(function* () {
            if ((yield* host.takeRoom(journal.runId === "run_render" ? ["render"] : needs, { wait: false })) === "taken") return yield* Effect.never;
            return { end: "released", reason: "elsewhere", status: "queued" } as const;
          }),
        ),
      // The control plane has this one run in line, and goes by what the worker tells it.
      answers: (operation, body) => {
        if (operation !== "claim" || cp.sent("claim").length < 2) return undefined;
        if (typeof body === "object" && body !== null && "noRoomFor" in body) return { body: { job: null, passedOver: needs } };
        handedOut += 1;
        return { body: { job: claimedRun("run_both") } };
      },
      options: { queues, capabilities: [] },
    });
    await until(() => expect(cp.sent("claim").length).toBeGreaterThan(6));
    expect(handedOut).toBe(1);
    expect(cp.sent("claim").at(-1)).toMatchObject({ noRoomFor: [needs] });
  });
});

describe("several workers on one machine", () => {
  const options = { queues: [workerQueue("gpu", 1)], capabilities: [] };

  // @spec INV-WF-099
  it("leave each other the GPU, whatever control planes they work for", async () => {
    let letGo = () => {};
    const told = new Promise<void>((resolve) => (letGo = resolve));
    await shift({
      jobs: [claimedRun("run_a")],
      engine: (flow, machine) =>
        Effect.scoped(Effect.andThen(machine.host.takeRoom(["gpu"], { wait: false }), Effect.promise(() => told))).pipe(Effect.andThen(finished(flow, machine))),
      options,
    });
    await until(() => expect(existsSync(machineFolder()) && readdirSync(machineFolder())).toHaveLength(1));
    const { cp } = await shift({ jobs: [], engine: finished, options });
    await until(() => expect(cp.sent("claim").length).toBeGreaterThan(2));
    expect(cp.sent("claim")).not.toContainEqual(expect.objectContaining({ available: ["gpu"] }));
    letGo();
    await until(() => expect(cp.sent("claim").at(-1)).toMatchObject({ available: ["gpu"] }));
  });

  // @spec INV-WF-102
  it("go on alone when the place they share cannot be used, and say so once", async () => {
    const file = join(tempDir(), "file");
    writeFileSync(file, "");
    vi.stubEnv("FACTORIFY_MACHINE_DIR", file);
    const printed: Array<string> = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((text) => printed.push(String(text)) > 0);
    const { cp } = await shift({ jobs: [], engine: finished, options });
    await until(() => expect(cp.sent("claim").length).toBeGreaterThan(2));
    write.mockRestore();
    expect(cp.sent("claim")).toContainEqual(expect.objectContaining({ available: ["gpu"] }));
    expect(cp.sent("claim")).not.toContainEqual(expect.objectContaining({ available: [] }));
    expect(printed.filter((text) => text.includes(file))).toHaveLength(1);
  });
});

describe("telling how a run ended", () => {
  // complete() gave up after 4 retries (about 15 s) and the lease stopped renewing when the job
  // ended, so a control-plane restart longer than that lost a finished, already-paid job, which
  // was then run again after its lease expired.
  it.each([
    ["finished", "finish-run", finished],
    ["failed", "complete", breaks],
  ] as const)("keeps the lease and goes on trying through an outage once a run has %s", async (_, report, engine) => {
    let reports = 0;
    const { cp, operations } = await shift({
      jobs: [claimedRun("run_a")],
      engine,
      answers: (operation) => (operation === report && (reports += 1) <= 6 ? { status: 503 } : undefined),
      options: { leaseRenewIntervalMs: 20, completeRetryBaseMs: 20 },
    });
    await until(() => expect(cp.sent("claim").length).toBeGreaterThan(2));
    expect(cp.sent(report)).toHaveLength(7);
    const sinceFirst = operations().slice(operations().indexOf(report));
    expect(sinceFirst.filter((operation) => operation === "renew-lease").length).toBeGreaterThan(3);
    // The other way to end a run is not used as well.
    expect(cp.sent("finish-run").length + cp.sent("complete").length).toBe(7);
  }, 30_000);

  // Every status but 409 and 404 was retried for about a minute, so a 400 or 401 completion
  // held the job's slot and renewed its lease for nothing before giving up.
  // @spec INV-DISPATCH-012
  it("stops at once when it is refused for good, and retries when the control plane is only busy", async () => {
    const { cp } = await shift({
      jobs: [claimedRun("run_400"), claimedRun("run_503")],
      engine: breaks,
      answers: (operation, body) => (operation === "complete" ? { status: JSON.stringify(body).includes("run_400") ? 400 : 503 } : undefined),
      options: { completeRetryBaseMs: 10 },
    });
    const reportsOf = (runId: string) => cp.sent("complete").filter((body) => JSON.stringify(body).includes(runId));
    await until(() => expect(reportsOf("run_503")).toHaveLength(11));
    expect(reportsOf("run_400")).toHaveLength(1);
  }, 30_000);
});

// @spec INV-DISPATCH-016
describe("what a stopped step had cost", () => {
  type Tools = Effect.Success<ReturnType<typeof toolsOf>>;
  /** A step that did this and was never saved, and then this end of the attempt. */
  const after =
    (work: (tools: Tools) => Effect.Effect<void, StepError>, end: Engine): Engine =>
    (flow, machine) =>
      toolsOf(machine).pipe(Effect.flatMap(work), Effect.andThen(Effect.suspend(() => end(flow, machine))), Effect.catchTag("StepError", Effect.die));
  const owing = (end: Engine) => after(({ addCost }) => addCost({ millicents: 40 }), end);
  /** Its program was to buy something, and did not say what it paid. */
  const unpriced = (end: Engine) => after(({ runCommand }) => Effect.asVoid(runCommand({ command: ["true"], spends: "shop" })), end);
  const untilStopped: Engine = () => Effect.never;

  it.each([
    ["the run was put down", putDown, []],
    ["the attempt broke", breaks, [{ errorSignature: "worker_defect" }]],
  ])("is reported when %s, and then forgotten", async (_, end, before) => {
    const { cp } = await shift({ jobs: [claimedRun("run_a")], engine: owing(end) });
    await until(() => expect(cp.sent("complete")).toMatchObject([...before, { stageId: "tea", costMillicents: 40 }]));
    await until(() => expect(makeOwedSpendStore(cp.url, "w1").kept()).toEqual([]));
  });

  // @spec INV-DUR-071
  it.each([
    ["the run was put down", putDown, {}, []],
    ["the attempt broke", breaks, {}, ["worker_defect"]],
    ["the lease was lost", untilStopped, { renewed: false }, []],
    ["it was cancelled", untilStopped, { cancelRequested: true }, ["cancel_requested"]],
  ])("is told with what the step used, though nobody was billed for it, when %s", async (_, end, renewal, failures) => {
    let isUsed = false;
    const { cp } = await shift({
      jobs: [claimedRun("run_a")],
      engine: unpriced((flow, machine) => {
        isUsed = true;
        return end(flow, machine);
      }),
      answers: (operation) => (operation === "renew-lease" ? { body: { renewed: true, leaseTtlSec: 0.6, ...(isUsed ? renewal : {}) } } : undefined),
    });
    await until(() => expect(cp.sent("stop-step")).toMatchObject([{ runId: "run_a", attempt: 2, name: "tea", costMillicents: 0, usage: [{ providerId: "shop", ok: true }] }]));
    expect(cp.sent("complete")).toMatchObject(failures.map((errorSignature) => ({ errorSignature })));
    await until(() => expect(makeOwedSpendStore(cp.url, "w1").kept()).toEqual([]));
  });

  // @spec INV-DUR-071
  it("leaves what the step used for the worker's next start when it is stopped, for that holds nothing up", async () => {
    const { cp, stop } = await shift({ jobs: [claimedRun("run_a")], engine: unpriced(untilStopped) });
    const store = makeOwedSpendStore(cp.url, "w1");
    await until(() => expect(store.kept()).toMatchObject([{ runId: "run_a", attempt: 2, owed: [{ step: "tea", costMillicents: 0, usage: [{ providerId: "shop", authMode: "unknown", ok: true }] }] }]));
    await stop();
    expect(cp.sent("stop-step")).toEqual([]);
    await shift({ jobs: [], engine: finished, options: { controlPlaneUrl: cp.url, client: makeControlPlaneClient({ baseUrl: cp.url, bearerToken: "t", workerId: "w1" }) } });
    await until(() => expect(cp.sent("stop-step")).toMatchObject([{ runId: "run_a", attempt: 2, name: "tea", usage: [{ providerId: "shop" }] }]));
    await until(() => expect(store.kept()).toEqual([]));
  });

  it("is kept for the worker's next start when the control plane does not hear it", async () => {
    const { cp } = await shift({
      jobs: [claimedRun("run_a")],
      engine: owing(putDown),
      answers: (operation) => (operation === "complete" ? { status: 503 } : undefined),
      options: { completeRetryBaseMs: 1 },
    });
    await until(() => expect(cp.sent("complete")).toHaveLength(11));
    await until(() => expect(cp.sent("claim").length).toBeGreaterThan(4));
    const store = makeOwedSpendStore(cp.url, "w1");
    expect(store.kept()).toEqual([{ runId: "run_a", attempt: 2, owed: [{ step: "tea", costMillicents: 40 }] }]);
    store.keep({ runId: "run_a", attempt: 2, owed: [] });
  });
});

describe("an answer that the worker cannot read", () => {
  const opened = { workflow: { name: tea.name, version: tea.version }, title: "Tea", input: {}, arm: {}, passMark: 80 };
  const givenBack = { attempt: 2, stageId: "tea", ok: false, retryable: true, errorSignature: "worker_shutdown" };

  // @spec INV-DISPATCH-075
  it("to a claim ends its claims, is told once, and gives the run back at once while the others go on", async () => {
    const jobs = [claimedRun("run_a"), { ...claimedRun("run_b"), priority: { level: 3 } }];
    let end = () => {};
    const ended = new Promise<void>((resolve) => (end = resolve));
    const { cp, told, over } = await shift({
      jobs: [],
      engine: (flow, machine) =>
        Effect.scoped(Effect.andThen(machine.host.takeRoom(["agent"], { wait: false }), Effect.promise(() => ended))).pipe(Effect.andThen(finished(flow, machine))),
      answers: (operation) => (operation === "claim" ? { body: { job: jobs.shift() ?? null } } : undefined),
      options: { queues: [workerQueue("agent", 3)], pollIntervalMs: 10, heartbeatIntervalMs: 100 },
    });
    await until(() => expect(cp.sent("complete")).toMatchObject([{ runId: "run_b", ...givenBack }]));
    await until(() => expect(cp.sent("drain")).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(cp.sent("claim")).toHaveLength(2);
    expect(told).toEqual([expect.stringMatching(/newer than this worker.*Update this worker/)]);
    expect(over()).toBeUndefined();
    end();
    await until(() => expect(over()).toContain("newer than this worker"));
    expect(cp.sent("finish-run")).toMatchObject([{ runId: "run_a" }]);
  }, 30_000);

  // @spec INV-DISPATCH-075
  it("to a claim ends its claims, also when it does not say which run it gives", async () => {
    const { cp, over } = await shift({
      jobs: [],
      engine: finished,
      answers: (operation) => (operation === "claim" ? { body: { job: { ...claimedRun("run_a"), attempts: "two" } } } : undefined),
      options: { pollIntervalMs: 10, heartbeatIntervalMs: 100 },
    });
    await until(() => expect(over()).toContain("newer than this worker"));
    expect(cp.sent("claim")).toHaveLength(1);
    expect(cp.sent("complete")).toEqual([]);
  }, 30_000);

  it("to a claim and that is not from a control plane at all changes nothing", async () => {
    const { cp, over } = await shift({ jobs: [], engine: finished, options: { pollIntervalMs: 10 } });
    let pages = 0;
    interceptFetch((url) => (url.endsWith("/claim") && (pages += 1) <= 3 ? new Response("<html>") : undefined));
    await until(() => expect(pages).toBeGreaterThan(3));
    const claims = cp.sent("claim").length;
    await until(() => expect(cp.sent("claim").length).toBeGreaterThan(claims));
    expect(over()).toBeUndefined();
  }, 30_000);

  // @spec INV-DISPATCH-076
  it("about a run fails no run, uses up no try and ends the worker's claims", async () => {
    const { cp, over } = await shift({
      jobs: [claimedRun("run_a"), claimedRun("run_b")],
      engine: runWorkflow,
      answers: (operation) => (operation === "open-run" ? { body: { ...opened, finished: [{ name: "x", kind: "a-newer-kind", outcome: { ok: true, value: 1 } }] } } : undefined),
      options: { pollIntervalMs: 10, heartbeatIntervalMs: 100 },
    });
    await until(() => expect(over()).toContain("newer than this worker"));
    expect(cp.sent("complete")).toMatchObject([{ runId: "run_a", ...givenBack }]);
    expect(cp.sent("claim")).toHaveLength(1);
  }, 30_000);

  it("about a run does not hide that the control plane then refuses the run", async () => {
    const { cp, over } = await shift({
      jobs: [claimedRun("run_a")],
      engine: (_, { journal }) => Effect.andThen(Effect.ignore(journal.stopStep({ name: "draft", costMillicents: 0 })), Effect.andThen(journal.open, Effect.never)),
      answers: (operation) => (operation === "stop-step" ? { body: { stopped: "maybe" } } : operation === "open-run" ? { status: 400, body: { error: "no such run" } } : undefined),
      options: { pollIntervalMs: 10, heartbeatIntervalMs: 100 },
    });
    await until(() => expect(over()).toContain("newer than this worker"));
    expect(cp.sent("complete")).toMatchObject([{ runId: "run_a", errorSignature: "journal_refused" }]);
  }, 30_000);

  // @spec INV-DISPATCH-075
  it("has the worker give back the run of a claim that is answered after it, however long the others go on", async () => {
    let answerSecond: (given: FakeAnswer) => void = () => undefined;
    let claims = 0;
    const { cp, over } = await shift({
      jobs: [],
      engine: (flow, machine) =>
        machine.journal.runId === "run_long" ? Effect.never : Effect.andThen(Effect.sleep("1500 millis"), runWorkflow(flow, machine)),
      answers: (operation) => {
        if (operation === "open-run") return { body: { ...opened, finished: "none" } };
        if (operation !== "claim") return undefined;
        claims += 1;
        return claims > 2 ? new Promise((resolve) => (answerSecond = resolve)) : { body: { job: claimedRun(claims === 1 ? "run_long" : "run_a") } };
      },
      options: { queues: [workerQueue("agent", 3)], pollIntervalMs: 10 },
    });
    await until(() => expect(cp.sent("complete")).toMatchObject([{ runId: "run_a", ...givenBack }]));
    expect(claims).toBe(3);
    answerSecond({ body: { job: claimedRun("run_b") } });
    await until(() => expect(cp.sent("complete")).toMatchObject([{ runId: "run_a" }, { runId: "run_b", ...givenBack }]));
    expect(over()).toBeUndefined();
  }, 30_000);
});

describe("the machine of a worker", () => {
  // @spec INV-WF-091
  it("is kept awake from the first run it holds until the last has ended", async () => {
    const dir = tempDir();
    const log = join(dir, "log");
    for (const name of ["caffeinate", "systemd-inhibit"]) fakeProgram(dir, name, [`echo $$ >> '${log}'`, "exec sleep 60"]);
    vi.stubEnv("PATH", `${dir}:${process.env["PATH"] ?? ""}`);
    const pids = () => linesOf(log).map(Number);
    const ends = new Map<string, () => void>();
    const jobs = [claimedRun("run_a"), claimedRun("run_b")];
    let mayClaim = false;
    const { cp } = await shift({
      jobs: [],
      engine: (flow, machine) =>
        Effect.scoped(
          Effect.andThen(machine.host.takeRoom(["agent"], { wait: false }), Effect.promise(() => new Promise<void>((resolve) => void ends.set(machine.journal.runId, resolve)))),
        ).pipe(Effect.andThen(finished(flow, machine))),
      answers: (operation) => (operation === "claim" ? { body: { job: (mayClaim ? jobs.shift() : undefined) ?? null } } : undefined),
      options: { queues: [workerQueue("agent", 3)] },
    });
    await until(() => expect(cp.sent("claim").length).toBeGreaterThan(2));
    expect(pids()).toEqual([]);
    mayClaim = true;
    await until(() => expect([ends.size, pids().length]).toEqual([2, 1]));
    const [pid = 0] = pids();
    ends.get("run_a")?.();
    await until(() => expect(cp.sent("finish-run")).toHaveLength(1));
    const claims = cp.sent("claim").length;
    await until(() => expect(cp.sent("claim").length).toBeGreaterThan(claims + 1));
    expect(isAlive(pid)).toBe(true);
    ends.get("run_b")?.();
    await until(() => expect(isAlive(pid)).toBe(false));
    expect(pids()).toEqual([pid]);
  }, 30_000);
});

describe("the lease of a run", () => {
  // As after an older database was put back under a worker that kept running: the attempt has the same number.
  // @spec INV-DISPATCH-077
  it("ends the attempt that the worker still has under way when it is given the run again, before the new one starts", async () => {
    const claude = fakeClaude("trap 'sleep 1; exit 0' TERM", "cat > /dev/null", "sleep 60 & wait");
    const jobs = [claimedRun("run_a")];
    let started = 0;
    let wasUp: boolean | undefined;
    const { cp, operations } = await shift({
      jobs: [],
      engine: (flow, machine) => {
        if ((started += 1) === 1) {
          return Effect.gen(function* () {
            const { addCost } = yield* toolsOf(machine);
            yield* addCost({ millicents: 40 });
            return yield* asksAnAgent(flow, machine);
          }).pipe(Effect.catchTag("StepError", Effect.die));
        }
        wasUp = isAlive(claude.pid());
        return finished(flow, machine);
      },
      answers: (operation) => (operation === "claim" ? { body: { job: jobs.shift() ?? null } } : undefined),
      options: { queues: [workerQueue("agent", 2)] },
    });
    await until(() => expect(claude.isUp()).toBe(true));
    jobs.push(claimedRun("run_a"));
    await until(() => expect(cp.sent("finish-run")).toHaveLength(1));
    expect({ started, wasUp }).toEqual({ started: 2, wasUp: false });
    // Told before the new attempt begins, and not as a failure.
    expect(operations().indexOf("complete")).toBeLessThan(operations().indexOf("finish-run"));
    expect(cp.sent("complete")).toMatchObject([{ runId: "run_a", costMillicents: 40, retryable: true, errorSignature: "worker_shutdown" }]);
  }, 30_000);

  it("is not renewed again once the run has ended, though a renewal is still being answered", async () => {
    const { cp } = await shift({
      jobs: [claimedRun("run_a")],
      engine: finished,
      answers: (operation) =>
        operation === "renew-lease" ? new Promise((resolve) => setTimeout(() => resolve({ body: { renewed: true, leaseTtlSec: 0.06 } }), 100)) : undefined,
    });
    await until(() => expect(cp.sent("finish-run")).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(cp.sent("renew-lease")).toHaveLength(1);
  });

  it("is kept until the cancellation has been heard", async () => {
    let reports = 0;
    const { cp, operations } = await shift({
      jobs: [claimedRun("run_a")],
      engine: () => Effect.succeed({ end: "cancelled" }),
      answers: (operation) => (operation === "complete" && (reports += 1) <= 6 ? { status: 503 } : undefined),
      options: { leaseRenewIntervalMs: 20, completeRetryBaseMs: 20 },
    });
    await until(() => expect(cp.sent("complete")).toHaveLength(7));
    const sinceFirst = operations().slice(operations().indexOf("complete"));
    expect(sinceFirst.filter((operation) => operation === "renew-lease").length).toBeGreaterThan(3);
  }, 30_000);

  // Renewal ran on a fixed 30 s interval and ignored the TTL the control plane granted, so a
  // 15 s lease lapsed mid-stage.
  // @spec INV-DISPATCH-013
  it("is renewed within a third of the time the control plane grants", async () => {
    const { operations } = await shift({
      jobs: [claimedRun("run_a")],
      engine: (flow, machine) => Effect.andThen(Effect.sleep("1500 millis"), finished(flow, machine)),
      // Renewals must come at least every 100 ms.
      answers: (operation) => (operation === "renew-lease" ? { body: { renewed: true, leaseTtlSec: 0.3 } } : undefined),
    });
    await until(() => expect(operations()).toContain("finish-run"));
    const during = operations().slice(operations().indexOf("claim"), operations().indexOf("finish-run"));
    expect(during.filter((operation) => operation === "renew-lease").length).toBeGreaterThanOrEqual(8);
  }, 30_000);

  // The control plane refuses a lease that has run out, so from then on the run may be another worker's.
  // @spec INV-DISPATCH-002, INV-WF-039
  it("stops the agent CLI when the lease has run out because it could not be renewed", async () => {
    const claude = fakeClaude("cat > /dev/null", "sleep 30");
    const { cp } = await shift({
      jobs: [claimedRun("run_a")],
      engine: asksAnAgent,
      answers: (operation) => (operation === "renew-lease" ? (claude.isUp() ? { status: 503 } : { body: { renewed: true, leaseTtlSec: 1 } }) : undefined),
    });
    await until(() => expect(claude.isUp()).toBe(true));
    const pid = claude.pid();
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 10_000 });
    await until(() => expect(cp.sent("claim").length).toBeGreaterThan(1));
  }, 30_000);

  // @spec INV-DISPATCH-002, INV-WF-039
  it("stops the agent CLI when the claim's own lease has run out and no renewal was ever answered", async () => {
    const claude = fakeClaude("cat > /dev/null", "sleep 30");
    let given = false;
    const { cp, operations } = await shift({
      jobs: [],
      engine: asksAnAgent,
      answers: (operation) => {
        if (operation === "renew-lease") return { status: 503 };
        if (operation !== "claim" || given) return undefined;
        given = true;
        return { body: { job: claimedRun("run_a"), leaseTtlSec: 3 } };
      },
    });
    await until(() => expect(claude.isUp()).toBe(true));
    const pid = claude.pid();
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false), { timeout: 10_000 });
    await until(() => expect(cp.sent("claim").length).toBeGreaterThan(1));
    expect(operations()).not.toContain("finish-run");
    // It asked again within a third of the lease, not after the usual 30 s.
    expect(cp.sent("renew-lease").length).toBeGreaterThan(1);
  }, 30_000);

  // @spec INV-WF-039
  it("counts the lease of a claim from when it asked, however late the answer comes", async () => {
    let askedAt = 0;
    const { cp } = await shift({
      jobs: [],
      engine: () => Effect.never,
      answers: (operation) => {
        if (operation === "renew-lease") return { status: 503 };
        if (operation !== "claim" || askedAt > 0) return undefined;
        askedAt = Date.now();
        return new Promise((resolve) => setTimeout(resolve, 2_000, { body: { job: claimedRun("run_a"), leaseTtlSec: 3 } }));
      },
    });
    // The worker has room for one run, so it asks for another once it has stopped this one.
    await vi.waitFor(() => expect(cp.sent("claim").length).toBeGreaterThan(1), { timeout: 10_000 });
    const heldMs = Date.now() - askedAt;
    expect(heldMs).toBeGreaterThanOrEqual(2_900);
    expect(heldMs).toBeLessThan(4_500);
  }, 30_000);

  // The renew reply gains cancelRequested once a run's cancellation is requested. The worker
  // stops the step (its agent CLI included) and reports the cancellation for its attempt.
  // @spec INV-DISPATCH-005
  it("brings a cancellation, which stops the agent CLI and is reported", async () => {
    const claude = fakeClaude("cat > /dev/null", "sleep 30");
    const { cp } = await shift({
      jobs: [claimedRun("run_a")],
      engine: asksAnAgent,
      answers: (operation) => (operation === "renew-lease" ? { body: { renewed: true, leaseTtlSec: 60, cancelRequested: claude.isUp() } } : undefined),
      options: { leaseRenewIntervalMs: 50 },
    });
    await until(() => expect(claude.isUp()).toBe(true));
    const pid = claude.pid();
    // Longer than the grace an agent is given before it is killed.
    await vi.waitFor(() => expect(cp.sent("complete")).toMatchObject([{ runId: "run_a", attempt: 2, ok: false, errorSignature: "cancel_requested" }]), { timeout: 15_000 });
    expect(isAlive(pid)).toBe(false);
  }, 30_000);
});
