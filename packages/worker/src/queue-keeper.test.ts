import { readWorkerQueues, type WorkerQueueSettings } from "@tx-agent-kit/application/control-plane/worker";
import { Effect, Exit, Fiber, Scope } from "effect";
import { describe, expect, it } from "vitest";
import { makeQueueKeeper } from "./queue-keeper";

const keeper = (settings: WorkerQueueSettings, unlimited: ReadonlyArray<string> = []) => {
  const read = readWorkerQueues(settings);
  if (!read.ok) throw new Error(read.message);
  return makeQueueKeeper(read.queues, () => undefined, unlimited);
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
    expect([second.settled(), third.settled()].sort()).toEqual([false, true]);
    await Promise.all([second.leave(), third.leave()]);
    expect(await Promise.all([second.answer(), third.answer()])).toEqual(["taken", "taken"]);
  });

  // @spec INV-WF-030, INV-WF-036
  it("counts every agent against the one queue for agents, and a rate limit with it", async () => {
    const queues = keeper({ "agent-bridge": 2, gpu: 1 }, ["agent:claude", "agent:codex"]);
    expect([queues.has("agent:claude"), queues.has("agent:pi")]).toEqual([true, false]);
    const both = taking(queues, ["agent:claude", "agent:codex"]);
    await both.answer();
    expect(queues.totals().inFlight).toBe(1);
    const second = taking(queues, ["agent:codex"]);
    await second.answer();
    expect(queues.available()).toEqual(["gpu"]);
    expect(await taking(queues, ["agent:claude"]).answer()).toBe("elsewhere");
    expect(await taking(queues, ["agent:pi"], true).answer()).toBe("elsewhere");
    queues.rateLimited(["agent:claude"]);
    queues.adjust({ ramFreeGb: 64, ramTotalGb: 128, swapUsedMb: 0, cpuBusy: 0 }, 0);
    expect(queues.totals().limit).toBe(2);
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
      queues.askWithRoom((free) => Effect.promise(() => new Promise<ReadonlyArray<string>>((resolve) => (answered = () => resolve(free))))),
    );
    await soon();
    const step = taking(queues, ["gpu"]);
    await soon();
    expect(step.settled()).toBe(false);
    answered();
    expect(await asking).toEqual(["gpu"]);
    expect(await step.answer()).toBe("taken");
  });

  it("is less after one rate limit, once, and what comes back goes to the one that waits", async () => {
    const queues = keeper({ agent: 4 });
    const load = { ramFreeGb: 64, ramTotalGb: 128, swapUsedMb: 0, cpuBusy: 0 };
    queues.rateLimited(["agent"]);
    queues.adjust(load, 0);
    expect(queues.totals().limit).toBe(2);
    for (const step of [taking(queues, ["agent"]), taking(queues, ["agent"])]) await step.answer();
    const third = taking(queues, ["agent"], true);
    await soon();
    expect(third.settled()).toBe(false);
    queues.adjust(load, 24 * 3600 * 1000);
    expect(await third.answer()).toBe("taken");
    expect(queues.totals()).toEqual({ limit: 3, inFlight: 3 });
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
