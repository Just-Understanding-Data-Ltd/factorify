import { readWorkerQueues, type WorkerQueueSettings } from "@tx-agent-kit/application/control-plane/worker";
import { Effect, Exit, Fiber, Scope } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import { makeQueueKeeper } from "./queue-keeper";

const HOUR_MS = 3600 * 1000;
const roomy = { ramFreeGb: 64, ramTotalGb: 128, swapUsedMb: 0, cpuBusy: 0, gpuBusy: 0.2 };
const clock = { atMs: 0 };
beforeEach(() => {
  clock.atMs = 0;
});

const keeper = (settings: WorkerQueueSettings, unlimited: ReadonlyArray<string> = []) => {
  const read = readWorkerQueues(settings);
  if (!read.ok) throw new Error(read.message);
  return makeQueueKeeper(read.queues, { unlimited, clock: () => clock.atMs });
};

/** Take room and keep it until the returned scope is closed. */
const taking = (queues: ReturnType<typeof keeper>, needs: ReadonlyArray<string>, wait = false) => {
  const scope = Scope.makeUnsafe();
  const answer = Effect.runFork(queues.room(needs, wait).pipe(Scope.provide(scope)));
  return {
    answer: () => Effect.runPromise(Fiber.join(answer)),
    settled: () => answer.pollUnsafe() !== undefined,
    interrupt: () => Effect.runPromise(Fiber.interrupt(answer)),
    leave: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};
const soon = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("room for a workflow's steps", () => {
  it("is refused for a capability this worker lacks, and always there for one without a queue", async () => {
    const queues = keeper({ gpu: 1 }, ["editor"]);
    expect(await taking(queues, ["render"], true).answer()).toBe("elsewhere");
    expect(await taking(queues, ["editor"]).answer()).toBe("taken");
    expect(await taking(queues, ["editor"]).answer()).toBe("taken");
    expect(await taking(queues, []).answer()).toBe("taken");
    expect(queues.available()).toEqual(["gpu", "editor"]);
  });

  // @spec INV-WF-030
  it("is given back when the step ends, to the one that waits", async () => {
    const queues = keeper({ gpu: 1 });
    const first = taking(queues, ["gpu"]);
    expect(await first.answer()).toBe("taken");
    expect(await taking(queues, ["gpu"]).answer()).toBe("elsewhere");
    const second = taking(queues, ["gpu"], true);
    const third = taking(queues, ["gpu"], true);
    await soon();
    expect([second.settled(), third.settled()]).toEqual([false, false]);
    await first.leave();
    await soon();
    expect([second.settled(), third.settled()]).toEqual([true, false]);
    await Promise.all([second.leave(), third.leave()]);
    expect(await Promise.all([second.answer(), third.answer()])).toEqual(["taken", "taken"]);
  });

  // @spec INV-WF-030, INV-WF-036
  it("counts every agent against the one queue for agents, and a rate limit with it", async () => {
    const queues = keeper({ "agent-bridge": 2, gpu: 1 }, ["agent:claude", "agent:codex"]);
    expect([queues.has("agent:claude"), queues.has("agent:pi")]).toEqual([true, false]);
    const both = taking(queues, ["agent:claude", "agent:codex"]);
    await both.answer();
    expect(queues.report()[0]).toMatchObject({ running: 1 });
    const second = taking(queues, ["agent:codex"]);
    await second.answer();
    expect(queues.available()).toEqual(["gpu"]);
    expect(await taking(queues, ["agent:claude"]).answer()).toBe("elsewhere");
    expect(await taking(queues, ["agent:pi"], true).answer()).toBe("elsewhere");
    queues.rateLimited(["agent:claude"]);
    queues.look(roomy);
    expect(queues.report()[0]).toMatchObject({ name: "agent-bridge", limit: 1 });
    await Promise.all([both.leave(), second.leave()]);
    expect(queues.available()).toEqual(["agent-bridge", "gpu", "agent:claude", "agent:codex"]);
  });

  it("follows an agent's own queue when it has one", async () => {
    const queues = keeper({ agent: 2, "agent:claude": 1 }, ["agent:codex"]);
    await taking(queues, ["agent:claude"]).answer();
    expect(queues.available()).toEqual(["agent", "agent:codex"]);
  });

  // @spec INV-WF-031
  it("is all of the queues or none, so two steps cannot each hold what the other needs", async () => {
    const queues = keeper({ gpu: 1, agent: 1 });
    const gpu = taking(queues, ["gpu"]);
    await gpu.answer();
    const both = taking(queues, ["agent", "gpu"], true);
    await soon();
    expect(both.settled()).toBe(false);
    expect(queues.available()).toEqual(["agent"]);
    await gpu.leave();
    expect(await both.answer()).toBe("taken");
    expect(queues.available()).toEqual([]);
  });

  it("is not taken while the worker asks for more work, which is told what is free", async () => {
    const queues = keeper({ gpu: 1 });
    let answered = () => {};
    const asking = Effect.runPromise(
      queues.claimWithRoom((free) => Effect.promise(() => new Promise<{ job: null; free: ReadonlyArray<string> }>((resolve) => (answered = () => resolve({ job: null, free }))))),
    );
    await soon();
    const step = taking(queues, ["gpu"]);
    await soon();
    expect(step.settled()).toBe(false);
    answered();
    expect((await asking).free).toEqual(["gpu"]);
    expect(await step.answer()).toBe("taken");
  });

  it("does not go to a step that waits either, before the control plane has answered", async () => {
    const queues = keeper({ gpu: 1, agent: 1 });
    const gpu = taking(queues, ["gpu"]);
    await gpu.answer();
    const both = taking(queues, ["gpu", "agent"], true);
    let answered = () => {};
    const asking = Effect.runPromise(
      queues.claimWithRoom((free) => Effect.promise(() => new Promise<{ job: null; free: ReadonlyArray<string> }>((resolve) => (answered = () => resolve({ job: null, free }))))),
    );
    await soon();
    await gpu.leave();
    await soon();
    expect(both.settled()).toBe(false);
    answered();
    expect((await asking).free).toEqual(["agent"]);
    expect(await both.answer()).toBe("taken");
  });

  it("is less after one rate limit, once, and what comes back goes to the one that waits", async () => {
    const queues = keeper({ agent: 4 });
    queues.rateLimited(["agent"]);
    queues.look(roomy);
    expect(queues.limit()).toBe(2);
    for (const step of [taking(queues, ["agent"]), taking(queues, ["agent"])]) await step.answer();
    const third = taking(queues, ["agent"], true);
    await soon();
    expect(third.settled()).toBe(false);
    clock.atMs = 24 * HOUR_MS;
    queues.look(roomy);
    expect(await third.answer()).toBe("taken");
    expect(queues.report()).toEqual([{ name: "agent", resource: "provider", limit: 3, slots: 4, running: 3, waiting: 0 }]);
  });

  it("is not kept by a step that stopped waiting", async () => {
    const queues = keeper({ gpu: 1 });
    const first = taking(queues, ["gpu"]);
    await first.answer();
    const gone = taking(queues, ["gpu"], true);
    await soon();
    await gone.interrupt();
    await first.leave();
    await soon();
    expect(queues.available()).toEqual(["gpu"]);
  });
});

describe("room on a GPU that two queues share", () => {
  const film = { slots: 1, resource: "gpu", memoryGb: 60 } as const;
  const thumb = { slots: 4, resource: "gpu", memoryGb: 20 } as const;
  /** One that leaves no room for a thumb beside it. */
  const huge = { ...film, memoryGb: 90 };
  /** One claim, which the control plane answers without a run. */
  const claim = (queues: ReturnType<typeof keeper>, passedOver?: ReadonlyArray<string>) =>
    Effect.runPromise(queues.claimWithRoom((free) => Effect.succeed({ job: null, free, passedOver }))).then(({ free }) => free);

  // @spec INV-WF-064
  it("is not offered to the control plane while the GPU has none, whatever slots are free", async () => {
    const queues = keeper({ film, thumb, agent: 1 });
    await taking(queues, ["thumb"]).answer();
    queues.look({ ...roomy, gpuBusy: 0.95 });
    expect(await claim(queues)).toEqual(["agent"]);
    expect(await taking(queues, ["thumb"]).answer()).toBe("elsewhere");
    queues.look(roomy);
    expect(await claim(queues)).toEqual(["film", "thumb", "agent"]);
    await taking(queues, ["thumb"]).answer();
    queues.look(roomy);
    // 20 + 20 + 60 GB is more than the host has to give, another 20 is not.
    expect(await claim(queues)).toEqual(["thumb", "agent"]);
  });

  // @spec INV-WF-062
  it("is kept for a run on the control plane that was passed over for too long", async () => {
    const queues = keeper({ film: huge, thumb });
    const small = [taking(queues, ["thumb"])];
    await small[0]?.answer();
    queues.look(roomy);
    small.push(taking(queues, ["thumb"]));
    queues.look(roomy);
    expect(await claim(queues, ["film"])).toEqual(["thumb"]);
    clock.atMs = 60_000;
    expect(await claim(queues, ["film"])).toEqual(["thumb"]);
    clock.atMs = 5 * 60_000;
    expect(await claim(queues, ["film"])).toEqual([]);
    const waits = taking(queues, ["thumb"], true);
    for (const step of small) await step.leave();
    expect(waits.settled()).toBe(false);
    expect(await claim(queues, ["film"])).toEqual(["film"]);
    expect(await taking(queues, ["film"]).answer()).toBe("taken");
    expect(waits.settled()).toBe(false);
  });

  // @spec INV-WF-062
  it("is no longer kept once that run went elsewhere, or this worker takes no more runs", async () => {
    for (const giveUp of [(queues: ReturnType<typeof keeper>) => claim(queues), (queues: ReturnType<typeof keeper>) => queues.takeNoRuns()]) {
      clock.atMs = 0;
      const queues = keeper({ film: huge, thumb });
      await claim(queues, ["film"]);
      clock.atMs = HOUR_MS;
      const waits = taking(queues, ["thumb"], true);
      await soon();
      expect(waits.settled()).toBe(false);
      await Promise.resolve(giveUp(queues));
      expect(await waits.answer()).toBe("taken");
    }
  });

  it("is reported for each queue, beside what the others run", async () => {
    const queues = keeper({ film, thumb });
    await taking(queues, ["film"]).answer();
    void taking(queues, ["thumb"], true).answer();
    await soon();
    expect(queues.report()).toEqual([
      { name: "film", resource: "gpu", limit: 1, slots: 1, running: 1, waiting: 0 },
      { name: "thumb", resource: "gpu", limit: 0, slots: 4, running: 0, waiting: 1 },
    ]);
  });
});
