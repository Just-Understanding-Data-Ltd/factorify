import { parseLanes } from "@tx-agent-kit/application/control-plane/worker";
import { Effect, Exit, Fiber, Scope } from "effect";
import { describe, expect, it } from "vitest";
import { makeLaneKeeper } from "./lane-keeper";

const keeper = (text: string, unlimited: ReadonlyArray<string> = []) => {
  const parsed = parseLanes(text);
  if (!parsed.ok) throw new Error(parsed.message);
  return makeLaneKeeper(parsed.lanes, () => undefined, unlimited);
};

/** Take room and keep it until the returned scope is closed. */
const taking = (lanes: ReturnType<typeof keeper>, needs: ReadonlyArray<string>, wait = false) => {
  const scope = Scope.makeUnsafe();
  const answer = Effect.runFork(lanes.room(needs, wait).pipe(Scope.provide(scope)));
  return {
    answer: () => Effect.runPromise(Fiber.join(answer)),
    settled: () => answer.pollUnsafe() !== undefined,
    interrupt: () => Effect.runPromise(Fiber.interrupt(answer)),
    leave: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};
const soon = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("room for a workflow's steps", () => {
  it("is refused for a capability this worker lacks, and always there for one without a lane", async () => {
    const lanes = keeper("gpu=1", ["editor"]);
    expect(await taking(lanes, ["render"], true).answer()).toBe("elsewhere");
    expect(await taking(lanes, ["editor"]).answer()).toBe("taken");
    expect(await taking(lanes, ["editor"]).answer()).toBe("taken");
    expect(await taking(lanes, []).answer()).toBe("taken");
    expect(lanes.available()).toEqual(["gpu", "editor"]);
  });

  // @spec INV-WF-030
  it("is given back when the step ends, to the one that waits", async () => {
    const lanes = keeper("gpu=1");
    const first = taking(lanes, ["gpu"]);
    expect(await first.answer()).toBe("taken");
    expect(await taking(lanes, ["gpu"]).answer()).toBe("elsewhere");
    const second = taking(lanes, ["gpu"], true);
    const third = taking(lanes, ["gpu"], true);
    await soon();
    expect([second.settled(), third.settled()]).toEqual([false, false]);
    await first.leave();
    await soon();
    expect([second.settled(), third.settled()].sort()).toEqual([false, true]);
    await Promise.all([second.leave(), third.leave()]);
    expect(await Promise.all([second.answer(), third.answer()])).toEqual(["taken", "taken"]);
  });

  // @spec INV-WF-030, INV-WF-036
  it("counts every agent against the one lane for agents, and a rate limit with it", async () => {
    const lanes = keeper("agent-bridge=2,gpu=1", ["agent:claude", "agent:codex"]);
    expect([lanes.has("agent:claude"), lanes.has("agent:pi")]).toEqual([true, false]);
    const both = taking(lanes, ["agent:claude", "agent:codex"]);
    await both.answer();
    expect(lanes.totals().inFlight).toBe(1);
    const second = taking(lanes, ["agent:codex"]);
    await second.answer();
    expect(lanes.available()).toEqual(["gpu"]);
    expect(await taking(lanes, ["agent:claude"]).answer()).toBe("elsewhere");
    expect(await taking(lanes, ["agent:pi"], true).answer()).toBe("elsewhere");
    lanes.rateLimited(["agent:claude"]);
    lanes.adjust({ ramFreeGb: 64, ramTotalGb: 128, swapUsedMb: 0, cpuBusy: 0 }, 0);
    expect(lanes.totals().limit).toBe(2);
    await Promise.all([both.leave(), second.leave()]);
    expect(lanes.available()).toEqual(["agent-bridge", "gpu", "agent:claude", "agent:codex"]);
  });

  it("follows an agent's own lane when it has one", async () => {
    const lanes = keeper("agent=2,agent:claude=1", ["agent:codex"]);
    await taking(lanes, ["agent:claude"]).answer();
    expect(lanes.available()).toEqual(["agent", "agent:codex"]);
  });

  // @spec INV-WF-031
  it("is all of the lanes or none, so two steps cannot each hold what the other needs", async () => {
    const lanes = keeper("gpu=1,agent=1");
    const gpu = taking(lanes, ["gpu"]);
    await gpu.answer();
    const both = taking(lanes, ["agent", "gpu"], true);
    await soon();
    expect(both.settled()).toBe(false);
    expect(lanes.available()).toEqual(["agent"]);
    await gpu.leave();
    expect(await both.answer()).toBe("taken");
    expect(lanes.available()).toEqual([]);
  });

  it("is not taken while the worker asks for more work, which is told what is free", async () => {
    const lanes = keeper("gpu=1");
    let answered = () => {};
    const asking = Effect.runPromise(
      lanes.askWithRoom((free) => Effect.promise(() => new Promise<ReadonlyArray<string>>((resolve) => (answered = () => resolve(free))))),
    );
    await soon();
    const step = taking(lanes, ["gpu"]);
    await soon();
    expect(step.settled()).toBe(false);
    answered();
    expect(await asking).toEqual(["gpu"]);
    expect(await step.answer()).toBe("taken");
  });

  it("is less after one rate limit, once, and what comes back goes to the one that waits", async () => {
    const lanes = keeper("agent=4");
    const load = { ramFreeGb: 64, ramTotalGb: 128, swapUsedMb: 0, cpuBusy: 0 };
    lanes.rateLimited(["agent"]);
    lanes.adjust(load, 0);
    expect(lanes.totals().limit).toBe(2);
    for (const step of [taking(lanes, ["agent"]), taking(lanes, ["agent"])]) await step.answer();
    const third = taking(lanes, ["agent"], true);
    await soon();
    expect(third.settled()).toBe(false);
    lanes.adjust(load, 24 * 3600 * 1000);
    expect(await third.answer()).toBe("taken");
    expect(lanes.totals()).toEqual({ limit: 3, inFlight: 3 });
  });

  it("is not kept by a step that stopped waiting", async () => {
    const lanes = keeper("gpu=1");
    const first = taking(lanes, ["gpu"]);
    await first.answer();
    const gone = taking(lanes, ["gpu"], true);
    await soon();
    await gone.interrupt();
    await first.leave();
    await soon();
    expect(lanes.available()).toEqual(["gpu"]);
  });
});
