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
