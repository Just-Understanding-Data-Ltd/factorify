import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { readWorkerQueues, workerQueue, type WorkerQueueSettings } from "@factorify/application/control-plane/worker";
import { tempDir } from "@factorify/testing/testing";
import { Effect, Exit, Fiber, Scope } from "effect";
import { beforeEach } from "vitest";
import { type MachineShare, openMachineShare } from "./machine-share";
import { makeQueueKeeper } from "./queue-keeper";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
/** From then on a reading shows what a task that has just started does on the GPU. */
const SHOWN_AFTER_MS = 10_000;
const roomy = { ramFreeGb: 64, ramTotalGb: 128, swapUsedMb: 0, cpuBusy: 0, gpuBusy: 0.2 };
const clock = { atMs: 0 };
beforeEach(() => {
  clock.atMs = 0;
});

const keeper = (settings: WorkerQueueSettings, unlimited: ReadonlyArray<string> = [], machine?: MachineShare) => {
  const read = readWorkerQueues(settings);
  if (!read.ok) throw new Error(read.message);
  return makeQueueKeeper(read.queues, { unlimited, clock: () => clock.atMs, ...(machine ? { machine, lookAgainMs: 5 } : {}) });
};

/** Take room and keep it until the returned scope is closed. */
const taking = (queues: Pick<ReturnType<typeof keeper>, "room">, needs: ReadonlyArray<string>, wait = false) => {
  const scope = Scope.makeUnsafe();
  const answer = Effect.runFork(queues.room(needs, wait).pipe(Scope.provide(scope)));
  return {
    answer: () => Fiber.join(answer),
    settled: () => answer.pollUnsafe() !== undefined,
    interrupt: () => Fiber.interrupt(answer),
    leave: () => Scope.close(scope, Exit.void),
  };
};
/** Ask the control plane for more work: it answers when told to, and `free` is what it heard to be free. */
const askingForWork = (queues: Pick<ReturnType<typeof keeper>, "claimWithRoom">) => {
  let answered = () => {};
  const asking = Effect.runPromise(
    queues.claimWithRoom((free) => Effect.promise(() => new Promise<{ job: null; free: ReadonlyArray<string> }>((resolve) => (answered = () => resolve({ job: null, free }))))),
  );
  return {
    free: async () => {
      answered();
      return (await asking).free;
    },
  };
};
const soon = Effect.sleep(20);
/** What a claim tells the control plane to be free here, which answers what the first run in line needs, if it was passed over. */
const claim = (queues: ReturnType<typeof keeper>, passedOver?: ReadonlyArray<string>) =>
  Effect.map(queues.claimWithRoom((free) => Effect.succeed({ job: null, free, passedOver })), ({ free }) => free);

describe("room for a workflow's steps", () => {
  it.effect("is refused for a capability this worker lacks, and always there for one without a queue", () => Effect.gen(function* () {
    const queues = keeper({ gpu: 1 }, ["editor"]);
    expect(yield* taking(queues, ["render"], true).answer()).toBe("elsewhere");
    expect(yield* taking(queues, ["editor"]).answer()).toBe("taken");
    expect(yield* taking(queues, ["editor"]).answer()).toBe("taken");
    expect(yield* taking(queues, []).answer()).toBe("taken");
    expect(queues.available()).toEqual(["gpu", "editor"]);
  }));

  // @spec INV-WF-030
  it.live("is given back when the step ends, to the one that waits", () => Effect.gen(function* () {
    const queues = keeper({ gpu: 1 });
    const first = taking(queues, ["gpu"]);
    expect(yield* first.answer()).toBe("taken");
    expect(yield* taking(queues, ["gpu"]).answer()).toBe("elsewhere");
    const second = taking(queues, ["gpu"], true);
    const third = taking(queues, ["gpu"], true);
    yield* soon;
    expect([second.settled(), third.settled()]).toEqual([false, false]);
    yield* first.leave();
    yield* soon;
    expect([second.settled(), third.settled()]).toEqual([true, false]);
    yield* Effect.all([second.leave(), third.leave()], { concurrency: "unbounded" });
    expect(yield* Effect.all([second.answer(), third.answer()], { concurrency: "unbounded" })).toEqual(["taken", "taken"]);
  }));

  // @spec INV-WF-030, INV-WF-036
  it.effect("counts every agent against the one queue for agents, and a rate limit with it", () => Effect.gen(function* () {
    const queues = keeper({ "agent-bridge": 2, gpu: 1 }, ["agent:claude", "agent:codex"]);
    expect([queues.has("agent:claude"), queues.has("agent:pi")]).toEqual([true, false]);
    const both = taking(queues, ["agent:claude", "agent:codex"]);
    yield* both.answer();
    expect(queues.report()[0]).toMatchObject({ running: 1 });
    const second = taking(queues, ["agent:codex"]);
    yield* second.answer();
    expect(queues.available()).toEqual(["gpu"]);
    expect(yield* taking(queues, ["agent:claude"]).answer()).toBe("elsewhere");
    expect(yield* taking(queues, ["agent:pi"], true).answer()).toBe("elsewhere");
    queues.rateLimited(["agent:claude"]);
    queues.look(roomy);
    expect(queues.report()[0]).toMatchObject({ name: "agent-bridge", limit: 1 });
    yield* Effect.all([both.leave(), second.leave()], { concurrency: "unbounded" });
    expect(queues.available()).toEqual(["agent-bridge", "gpu", "agent:claude", "agent:codex"]);
  }));

  it.effect("follows an agent's own queue when it has one", () => Effect.gen(function* () {
    const queues = keeper({ agent: 2, "agent:claude": 1 }, ["agent:codex"]);
    yield* taking(queues, ["agent:claude"]).answer();
    expect(queues.available()).toEqual(["agent", "agent:codex"]);
  }));

  // @spec INV-WF-036
  it.effect("is not there for an agent with a queue of its own while that agent cannot be asked", () => Effect.gen(function* () {
    const missing = ["agent:claude"];
    const queues = makeQueueKeeper([workerQueue("agent", 2), workerQueue("agent:claude", 1)], { missing });
    expect([queues.has("agent:claude"), queues.available()]).toEqual([false, ["agent"]]);
    expect(yield* taking(queues, ["agent:claude"], true).answer()).toBe("elsewhere");
    missing.pop();
    expect(queues.available()).toEqual(["agent", "agent:claude"]);
    expect(yield* taking(queues, ["agent:claude"]).answer()).toBe("taken");
  }));

  // @spec INV-WF-031
  it.live("is all of the queues or none, so two steps cannot each hold what the other needs", () => Effect.gen(function* () {
    const queues = keeper({ gpu: 1, agent: 1 });
    const gpu = taking(queues, ["gpu"]);
    yield* gpu.answer();
    const both = taking(queues, ["agent", "gpu"], true);
    yield* soon;
    expect(both.settled()).toBe(false);
    expect(queues.available()).toEqual(["agent"]);
    yield* gpu.leave();
    expect(yield* both.answer()).toBe("taken");
    expect(queues.available()).toEqual([]);
  }));

  // @spec INV-WF-064
  it.live("is not taken while the worker asks for more work, which is told what is free", () => Effect.gen(function* () {
    const queues = keeper({ gpu: 1 });
    const asking = askingForWork(queues);
    yield* soon;
    const step = taking(queues, ["gpu"]);
    yield* soon;
    expect(step.settled()).toBe(false);
    expect(yield* Effect.promise(() => asking.free())).toEqual(["gpu"]);
    expect(yield* step.answer()).toBe("taken");
  }));

  // @spec INV-WF-064
  it.live("does not go to a step that waits either, before the control plane has answered", () => Effect.gen(function* () {
    const queues = keeper({ gpu: 1, agent: 1 });
    const gpu = taking(queues, ["gpu"]);
    yield* gpu.answer();
    const both = taking(queues, ["gpu", "agent"], true);
    const asking = askingForWork(queues);
    yield* soon;
    yield* gpu.leave();
    yield* soon;
    expect(both.settled()).toBe(false);
    expect(yield* Effect.promise(() => asking.free())).toEqual(["agent"]);
    expect(yield* both.answer()).toBe("taken");
  }));

  it.live("is less after one rate limit, once, and what comes back goes to the one that waits", () => Effect.gen(function* () {
    const queues = keeper({ agent: 4 });
    queues.rateLimited(["agent"]);
    queues.look(roomy);
    expect(queues.limit()).toBe(2);
    for (const step of [taking(queues, ["agent"]), taking(queues, ["agent"])]) yield* step.answer();
    const third = taking(queues, ["agent"], true);
    yield* soon;
    expect(third.settled()).toBe(false);
    clock.atMs = 24 * HOUR_MS;
    queues.look(roomy);
    expect(yield* third.answer()).toBe("taken");
    expect(queues.report()).toEqual([{ name: "agent", resource: "provider", limit: 3, slots: 4, running: 3, waiting: 0 }]);
  }));

  it.live("is not kept by a step that stopped waiting", () => Effect.gen(function* () {
    const queues = keeper({ gpu: 1 });
    const first = taking(queues, ["gpu"]);
    yield* first.answer();
    const gone = taking(queues, ["gpu"], true);
    yield* soon;
    yield* gone.interrupt();
    yield* first.leave();
    yield* soon;
    expect(queues.available()).toEqual(["gpu"]);
  }));
});

describe("room on a GPU that two queues share", () => {
  const film = { slots: 1, resource: "gpu", memoryGb: 60 } as const;
  const thumb = { slots: 4, resource: "gpu", memoryGb: 20 } as const;
  /** One that leaves no room for a thumb beside it. */
  const huge = { ...film, memoryGb: 90 };
  // @spec INV-WF-064
  it.effect("is not offered to the control plane while the GPU has none, whatever slots are free", () => Effect.gen(function* () {
    const queues = keeper({ film, thumb, agent: 1 });
    yield* taking(queues, ["thumb"]).answer();
    queues.look({ ...roomy, gpuBusy: 0.95 });
    expect(yield* claim(queues)).toEqual(["agent"]);
    expect(yield* taking(queues, ["thumb"]).answer()).toBe("elsewhere");
    clock.atMs += SHOWN_AFTER_MS;
    queues.look(roomy);
    expect(yield* claim(queues)).toEqual(["film", "thumb", "agent"]);
    yield* taking(queues, ["thumb"]).answer();
    clock.atMs += SHOWN_AFTER_MS;
    queues.look(roomy);
    // 20 + 20 + 60 GB is more than the host has to give, another 20 is not.
    expect(yield* claim(queues)).toEqual(["thumb", "agent"]);
  }));

  // @spec INV-WF-062
  it.effect("is kept for a run on the control plane that was passed over for too long", () => Effect.gen(function* () {
    const queues = keeper({ film: huge, thumb });
    const first = taking(queues, ["thumb"]);
    yield* first.answer();
    clock.atMs = SHOWN_AFTER_MS;
    queues.look(roomy);
    const second = taking(queues, ["thumb"]);
    clock.atMs = 2 * SHOWN_AFTER_MS;
    queues.look(roomy);
    expect(yield* claim(queues, ["film"])).toEqual(["thumb"]);
    clock.atMs += 4 * MINUTE_MS;
    expect(yield* claim(queues, ["film"])).toEqual(["thumb"]);
    clock.atMs += MINUTE_MS;
    expect(yield* claim(queues, ["film"])).toEqual([]);
    const waits = taking(queues, ["thumb"], true);
    for (const step of [first, second]) yield* step.leave();
    expect(waits.settled()).toBe(false);
    expect(yield* claim(queues, ["film"])).toEqual(["film"]);
    expect(yield* taking(queues, ["film"]).answer()).toBe("taken");
    expect(waits.settled()).toBe(false);
  }));

  // @spec INV-WF-062, INV-WF-064
  it.live("is refused to the control plane for two queues together that each have some, and kept for that run after five minutes", () => Effect.gen(function* () {
    const queues = keeper({ film, render: { slots: 2, memoryGb: 30 } });
    /** What a claim tells the control plane, which answers what the first run in line needs, if it was passed over. */
    const told = (passedOver?: ReadonlyArray<string>) =>
      Effect.map(queues.claimWithRoom((free, noRoomFor) => Effect.succeed({ job: null, free, noRoomFor, passedOver })), ({ free, noRoomFor }) => ({ free, noRoomFor }));
    queues.look(roomy);
    const first = taking(queues, ["render"]);
    yield* first.answer();
    expect(yield* told()).toEqual({ free: ["film", "render"], noRoomFor: [] });
    // 30 GB run, and it needs 60 and 30 more of the 96 there are.
    for (let n = 0; n < 2; n += 1) expect(yield* taking(queues, ["film", "render"]).answer()).toBe("elsewhere");
    const refused = [["film", "render"]];
    expect(yield* told(["film", "render"])).toEqual({ free: ["film", "render"], noRoomFor: refused });
    clock.atMs = 5 * MINUTE_MS;
    expect(yield* told(["film", "render"])).toEqual({ free: ["film"], noRoomFor: refused });
    const waits = taking(queues, ["render"], true);
    yield* soon;
    expect(waits.settled()).toBe(false);
    yield* first.leave();
    expect(yield* told(["film", "render"])).toEqual({ free: ["film", "render"], noRoomFor: [] });
    expect(yield* taking(queues, ["film", "render"]).answer()).toBe("taken");
    expect(waits.settled()).toBe(false);
  }));

  // @spec INV-WF-064
  it.effect("is refused for two queues together only until there is enough, whoever may come for it then", () => Effect.gen(function* () {
    const queues = keeper({ film, render: { slots: 2, memoryGb: 30 } });
    const refused = Effect.map(queues.claimWithRoom((_, noRoomFor) => Effect.succeed({ job: null, noRoomFor })), ({ noRoomFor }) => noRoomFor);
    queues.look(roomy);
    const first = taking(queues, ["render"]);
    yield* first.answer();
    yield* taking(queues, ["film", "render"]).answer();
    expect(yield* refused).toEqual([["film", "render"]]);
    yield* first.leave();
    expect(yield* refused).toEqual([]);
  }));

  // @spec INV-WF-062
  it.effect("is offered to the run it was kept for, also when a step of another run was refused a part of that", () => Effect.gen(function* () {
    const queues = keeper({ film, render: { slots: 2, memoryGb: 30 }, agent: 1 });
    queues.look(roomy);
    const first = taking(queues, ["render"]);
    yield* first.answer();
    yield* taking(queues, ["film", "render"]).answer();
    const all = ["film", "render", "agent"];
    yield* claim(queues, all);
    clock.atMs = 5 * MINUTE_MS;
    yield* first.leave();
    const offered = yield* queues.claimWithRoom((free, noRoomFor) => Effect.succeed({ job: {}, free, noRoomFor }));
    expect(offered).toMatchObject({ free: all, noRoomFor: [] });
    expect(yield* taking(queues, all).answer()).toBe("taken");
  }));

  // @spec INV-WF-062
  it.effect("goes to a run that is handed over before the one it was kept for, which keeps its turn", () => Effect.gen(function* () {
    const queues = keeper({ film, agent: 1 });
    const both = ["film", "agent"];
    const first = taking(queues, ["film"]);
    yield* first.answer();
    yield* claim(queues, both);
    clock.atMs = 5 * MINUTE_MS;
    yield* first.leave();
    // An older run is ahead of it in line again, as after a wait. Refused here, it would be handed over again without end.
    expect(yield* queues.claimWithRoom((free) => Effect.succeed({ job: {}, free }))).toMatchObject({ free: both });
    const older = taking(queues, ["film"]);
    expect(yield* older.answer()).toBe("taken");
    yield* older.leave();
    expect(yield* taking(queues, ["film"]).answer()).toBe("elsewhere");
    expect(yield* taking(queues, both).answer()).toBe("taken");
  }));

  // @spec INV-WF-062
  it.live("is no longer kept once that run went elsewhere, or this worker takes no more runs", () => Effect.gen(function* () {
    for (const giveUp of [(queues: ReturnType<typeof keeper>) => claim(queues), (queues: ReturnType<typeof keeper>) => Effect.sync(() => queues.takeNoRuns())]) {
      clock.atMs = 0;
      const queues = keeper({ film: huge, thumb });
      yield* claim(queues, ["film"]);
      clock.atMs = HOUR_MS;
      const waits = taking(queues, ["thumb"], true);
      yield* soon;
      expect(waits.settled()).toBe(false);
      yield* giveUp(queues);
      expect(yield* waits.answer()).toBe("taken");
    }
  }));

  // @spec INV-WF-099
  it.effect("is not told by a reading that came too soon after this worker's own last task started", () => Effect.gen(function* () {
    const queues = keeper({ film, thumb });
    clock.atMs = 14_900;
    yield* taking(queues, ["film"]).answer();
    for (const atMs of [15_000, 24_899]) {
      clock.atMs = atMs;
      queues.look(roomy);
      expect(yield* taking(queues, ["thumb"]).answer()).toBe("elsewhere");
    }
    clock.atMs = 24_900;
    queues.look(roomy);
    expect(yield* taking(queues, ["thumb"]).answer()).toBe("taken");
  }));

  // @spec INV-WF-060
  it.effect("is for one task more than ran at the last reading, however many steps a run goes on with", () => Effect.gen(function* () {
    const queues = keeper({ thumb });
    const [one, two] = [queues.forRun(), queues.forRun()];
    const first = taking(one, ["thumb"]);
    yield* first.answer();
    clock.atMs = SHOWN_AFTER_MS;
    queues.look(roomy);
    expect(yield* taking(two, ["thumb"]).answer()).toBe("taken");
    yield* first.leave();
    expect(yield* taking(one, ["thumb"]).answer()).toBe("taken");
    expect(queues.report()).toMatchObject([{ running: 2 }]);
    expect(yield* taking(queues, ["thumb"]).answer()).toBe("elsewhere");
    clock.atMs += SHOWN_AFTER_MS;
    queues.look(roomy);
    expect(yield* taking(queues, ["thumb"]).answer()).toBe("taken");
  }));

  it.live("is reported for each queue, beside what the others run", () => Effect.gen(function* () {
    const queues = keeper({ film, thumb });
    yield* taking(queues, ["film"]).answer();
    taking(queues, ["thumb"], true);
    yield* soon;
    expect(queues.report()).toEqual([
      { name: "film", resource: "gpu", limit: 1, slots: 1, running: 1, waiting: 0 },
      { name: "thumb", resource: "gpu", limit: 0, slots: 4, running: 0, waiting: 1 },
    ]);
  }));
});

describe("room for the steps of one run", () => {
  afterEach(() => vi.useRealTimers());
  // @spec INV-WF-070, INV-WF-060
  it.effect("stays the run's when it goes straight on to a step that needs the same, however long others have waited", () => Effect.gen(function* () {
    const queues = keeper({ gpu: 1, agent: 1 });
    const film = queues.forRun();
    const first = taking(film, ["gpu"]);
    yield* first.answer();
    // One run waits for it on the control plane, and then a step of another one here.
    yield* claim(queues, ["gpu"]);
    clock.atMs = 1;
    const other = taking(queues.forRun(), ["gpu"], true);
    clock.atMs = 30 * MINUTE_MS;
    yield* first.leave();
    expect(queues.available()).toEqual(["agent"]);
    const second = taking(film, ["gpu"]);
    expect([yield* second.answer(), other.settled()]).toEqual(["taken", false]);
    expect(queues.report()[0]).toMatchObject({ name: "gpu", running: 1 });
    yield* second.leave();
    film.end();
    // The one that waited longest is next.
    expect(yield* claim(queues, ["gpu"])).toEqual(["gpu", "agent"]);
    yield* claim(queues);
    expect(yield* other.answer()).toBe("taken");
  }));

  // @spec INV-WF-070
  it.effect("goes to one that has waited once the run has had it for an hour, and comes back in turn", () => Effect.gen(function* () {
    const queues = keeper({ gpu: 1 });
    const [film, short] = [queues.forRun(), queues.forRun()];
    const clip = (atMs: number) => Effect.gen(function* () {
      const step = taking(film, ["gpu"], true);
      expect(yield* step.answer()).toBe("taken");
      clock.atMs = atMs;
      yield* step.leave();
    });
    yield* clip(59 * MINUTE_MS);
    const other = taking(short, ["gpu"], true);
    // Nobody has waited for long, so the run goes on, but by now it has had the room for more than an hour.
    yield* clip(63 * MINUTE_MS);
    yield* clip(65 * MINUTE_MS);
    const next = taking(film, ["gpu"], true);
    expect(yield* other.answer()).toBe("taken");
    expect(next.settled()).toBe(false);
    yield* other.leave();
    short.end();
    expect(yield* next.answer()).toBe("taken");
  }));

  // @spec INV-WF-070
  it.effect.each([
    ["starts a step that needs something else", ["render"]],
    ["starts a step that needs no room", []],
    ["starts a step that this worker cannot do", ["gpu", "editor"]],
  ] as const)("goes back at once when the run %s", ([, needs]) => Effect.gen(function* () {
    const queues = keeper({ gpu: 1, render: 1 });
    const film = queues.forRun();
    const shot = taking(film, ["gpu"]);
    yield* shot.answer();
    yield* shot.leave();
    expect(queues.available()).toEqual(["render"]);
    const next = taking(film, needs);
    yield* next.answer();
    expect(queues.available()).toContain("gpu");
  }));

  // @spec INV-WF-070
  it.effect("goes back by itself when the run starts nothing", () => Effect.gen(function* () {
    const queues = keeper({ gpu: 1 });
    const film = queues.forRun();
    const shot = taking(film, ["gpu"]);
    yield* shot.answer();
    const other = taking(queues, ["gpu"], true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    yield* shot.leave();
    vi.advanceTimersByTime(999);
    expect(queues.report()).toMatchObject([{ running: 1, waiting: 1 }]);
    vi.advanceTimersByTime(1);
    expect(queues.report()).toMatchObject([{ running: 1, waiting: 0 }]);
    expect(yield* other.answer()).toBe("taken");
  }));

  // @spec INV-WF-070
  it.live("goes to the first in line at once when another step of the run waits for it already", () => Effect.gen(function* () {
    const queues = keeper({ agent: 1 });
    const run = queues.forRun();
    const first = taking(run, ["agent"]);
    yield* first.answer();
    const other = taking(queues.forRun(), ["agent"], true);
    yield* soon;
    const sibling = taking(run, ["agent"], true);
    yield* soon;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    yield* first.leave();
    expect([yield* other.answer(), sibling.settled()]).toEqual(["taken", false]);
  }));

  // @spec INV-WF-070
  it.effect("is each step's own, so what runs beside it keeps its room", () => Effect.gen(function* () {
    const queues = keeper({ gpu: 1, agent: 3 });
    const run = queues.forRun();
    const [draft, title, shot] = [taking(run, ["agent"]), taking(run, ["agent"]), taking(run, ["gpu"])];
    yield* Effect.all([draft.answer(), title.answer(), shot.answer()], { concurrency: "unbounded" });
    yield* draft.leave();
    yield* title.leave();
    const edit = taking(run, ["agent"]);
    yield* edit.answer();
    // One was taken over, the other given back, and the GPU never left.
    expect(queues.report().map(({ running }) => running)).toEqual([1, 1]);
  }));

  // @spec INV-WF-070, INV-WF-032
  it.effect("is not kept when its resource has to do less meanwhile", () => Effect.gen(function* () {
    const queues = keeper({ agent: 2 });
    const [one, two] = [queues.forRun(), queues.forRun()];
    const [first, other] = [taking(one, ["agent"]), taking(two, ["agent"])];
    yield* Effect.all([first.answer(), other.answer()], { concurrency: "unbounded" });
    queues.rateLimited(["agent"]);
    queues.look(roomy);
    yield* first.leave();
    expect(yield* taking(one, ["agent"]).answer()).toBe("elsewhere");
    expect(queues.report()).toMatchObject([{ limit: 1, running: 1 }]);
  }));

  // @spec INV-WF-070
  it.effect("is not lost because the last reading still shows what the step before took", () => Effect.gen(function* () {
    const queues = keeper({ "gpu:light": 2 });
    const [one, two] = [queues.forRun(), queues.forRun()];
    const first = taking(one, ["gpu:light"]);
    yield* first.answer();
    clock.atMs = SHOWN_AFTER_MS;
    queues.look({ ...roomy, gpuMemoryTotalGb: 24, gpuMemoryFull: 0.4 });
    yield* taking(two, ["gpu:light"]).answer();
    queues.look({ ...roomy, gpuMemoryTotalGb: 24, gpuMemoryFull: 0.8 });
    yield* first.leave();
    expect(yield* taking(one, ["gpu:light"]).answer()).toBe("taken");
    // A run that has nothing yet goes by that reading.
    expect(queues.report()).toMatchObject([{ running: 2 }]);
  }));

  // @spec INV-WF-070, INV-WF-064
  it.live("goes on while the control plane is asked for more work, which was not offered it", () => Effect.gen(function* () {
    const queues = keeper({ gpu: 1 });
    const film = queues.forRun();
    const first = taking(film, ["gpu"]);
    yield* first.answer();
    const asking = askingForWork(queues);
    yield* soon;
    yield* first.leave();
    const second = taking(film, ["gpu"]);
    expect(yield* second.answer()).toBe("taken");
    expect(yield* Effect.promise(() => asking.free())).toEqual([]);
  }));
});

describe("room on a machine with several workers", () => {
  const open: Array<MachineShare> = [];
  afterEach(() => {
    for (const each of open.splice(0)) each.tell({ running: [], waiting: [] });
  });
  /** Workers of one machine, which share nothing but a folder. */
  const workers = (...settings: ReadonlyArray<WorkerQueueSettings>) => {
    const folder = tempDir();
    const keepers = settings.map((queues) => {
      const machine = openMachineShare({ folder });
      open.push(machine);
      return keeper(queues, [], machine);
    });
    const worker = (index: number) => {
      const found = keepers[index];
      if (found === undefined) throw new Error(`There is no worker ${index}`);
      return found;
    };
    return { folder, worker };
  };
  const busy = { ...roomy, gpuBusy: 0.95 };

  // @spec INV-WF-099, INV-WF-064
  it.live("has one GPU: while one of them uses it the others wait, and offer none to their control planes", () => Effect.gen(function* () {
    const { worker, folder } = workers({ gpu: 1 }, { gpu: 1, agent: 1 });
    const first = taking(worker(0), ["gpu"]);
    expect(yield* first.answer()).toBe("taken");
    expect(yield* taking(worker(1), ["gpu"]).answer()).toBe("elsewhere");
    expect(yield* claim(worker(1))).toEqual(["agent"]);
    const second = taking(worker(1), ["agent", "gpu"], true);
    yield* soon;
    expect(second.settled()).toBe(false);
    yield* first.leave();
    expect(yield* second.answer()).toBe("taken");
    expect(yield* claim(worker(0))).toEqual([]);
    yield* second.leave();
    expect(yield* claim(worker(0))).toEqual(["gpu"]);
    expect(readdirSync(folder)).toEqual([]);
  }));

  // @spec INV-WF-099
  it.live("has room for one more when the reading shows it, also for a worker whose own slot is all it has", () => Effect.gen(function* () {
    const { worker } = workers({ thumb: { slots: 4, resource: "gpu" } }, { gpu: 1 });
    yield* taking(worker(0), ["thumb"]).answer();
    const step = taking(worker(1), ["gpu"], true);
    worker(1).look(roomy);
    yield* soon;
    // Its model may still be loading.
    expect(step.settled()).toBe(false);
    clock.atMs = 15_000;
    worker(1).look(busy);
    yield* soon;
    expect(step.settled()).toBe(false);
    worker(1).look(roomy);
    expect(yield* step.answer()).toBe("taken");
  }));

  // @spec INV-WF-099, INV-WF-064
  it.live("has the slots of a GPU queue once: a second heavy task waits, though the GPU looks idle while the first one loads its model", () => Effect.gen(function* () {
    const { worker } = workers({ "gpu:heavy": 1 }, { "gpu:heavy": 1, "gpu:light": 2 });
    const first = taking(worker(0), ["gpu:heavy"]);
    yield* first.answer();
    clock.atMs = 15_000;
    worker(1).look(roomy);
    expect(yield* claim(worker(1))).toEqual(["gpu:light"]);
    const second = taking(worker(1), ["gpu:heavy"], true);
    yield* soon;
    expect(second.settled()).toBe(false);
    expect(worker(1).report()).toMatchObject([{ name: "gpu:heavy", limit: 0, waiting: 1 }, { name: "gpu:light", limit: 1 }]);
    expect([worker(0).limit(), worker(1).limit()]).toEqual([1, 1]);
    yield* first.leave();
    expect(yield* second.answer()).toBe("taken");
  }));

  // @spec INV-WF-100
  it.effect("has one memory", () => Effect.gen(function* () {
    const { worker } = workers({ film: { slots: 1, resource: "gpu", memoryGb: 60 } }, { render: { slots: 4, memoryGb: 30 } });
    worker(1).look(roomy);
    const film = taking(worker(0), ["film"]);
    yield* film.answer();
    yield* taking(worker(1), ["render"]).answer();
    expect(yield* taking(worker(1), ["render"]).answer()).toBe("elsewhere");
    yield* film.leave();
    expect(yield* taking(worker(1), ["render"]).answer()).toBe("taken");
  }));

  // @spec INV-WF-101
  it.live("goes to whoever has waited longest, also when the worker that frees it has another that waits", () => Effect.gen(function* () {
    const { worker } = workers({ gpu: 1 }, { gpu: 1 });
    const turns: Array<string> = [];
    const steps: Array<Fiber.Fiber<void>> = [];
    for (const [index, name] of [[0, "a"], [1, "b"], [0, "c"], [1, "d"], [0, "e"]] as const) {
      clock.atMs += 10;
      const step = taking(worker(index), ["gpu"], true);
      steps.push(
        yield* Effect.forkChild(
          Effect.gen(function* () {
            yield* step.answer();
            turns.push(name);
            yield* soon;
            yield* step.leave();
          }),
        ),
      );
      yield* soon;
    }
    yield* Fiber.joinAll(steps);
    expect(turns).toEqual(["a", "b", "c", "d", "e"]);
  }));

  // @spec INV-WF-101
  it.live("is left to a run that waits on the control plane of another worker, for as long as that one has room for it", () => Effect.gen(function* () {
    const { worker } = workers({ gpu: 1 }, { gpu: 1, agent: 1 });
    const first = taking(worker(0), ["gpu"]);
    yield* first.answer();
    expect(yield* claim(worker(1), ["agent", "gpu"])).toEqual(["agent"]);
    clock.atMs = 10;
    const next = taking(worker(0), ["gpu"], true);
    yield* first.leave();
    yield* soon;
    expect(next.settled()).toBe(false);
    // Without an agent of its own to spare it cannot take the run, so it keeps nobody waiting.
    const draft = taking(worker(1), ["agent"]);
    yield* draft.answer();
    expect(yield* next.answer()).toBe("taken");
    yield* draft.leave();
    clock.atMs = 20;
    const last = taking(worker(0), ["gpu"], true);
    yield* next.leave();
    yield* soon;
    expect(last.settled()).toBe(false);
    expect(yield* claim(worker(1), ["agent", "gpu"])).toEqual(["gpu", "agent"]);
    const claimed = taking(worker(1), ["agent", "gpu"]);
    expect(yield* claimed.answer()).toBe("taken");
    yield* claimed.leave();
    expect(yield* last.answer()).toBe("taken");
  }));

  // @spec INV-WF-070, INV-WF-101
  it.live("is not taken by another worker between two steps of one run, whose second it counts anew", () => Effect.gen(function* () {
    const { worker, folder } = workers({ gpu: 1 }, { gpu: 1 });
    const film = worker(0).forRun();
    const first = taking(film, ["gpu"]);
    yield* first.answer();
    const other = taking(worker(1), ["gpu"], true);
    clock.atMs = 30 * MINUTE_MS;
    yield* first.leave();
    yield* soon;
    const second = taking(film, ["gpu"]);
    expect([yield* second.answer(), other.settled()]).toEqual(["taken", false]);
    expect(openMachineShare({ folder }).others().running).toMatchObject([{ sinceMs: 30 * MINUTE_MS }]);
    yield* second.leave();
    film.end();
    expect(yield* other.answer()).toBe("taken");
  }));

  // @spec INV-WF-099
  it.effect("is free for the others as soon as a step ends, also while its worker asks for more work", () => Effect.gen(function* () {
    const { worker } = workers({ gpu: 1 }, { gpu: 1 });
    const first = taking(worker(0), ["gpu"]);
    yield* first.answer();
    const second = taking(worker(1), ["gpu"], true);
    let answered = () => {};
    const asking = yield* Effect.forkChild(worker(0).claimWithRoom(() => Effect.promise(() => new Promise<{ job: null }>((resolve) => (answered = () => resolve({ job: null }))))), { startImmediately: true });
    yield* first.leave();
    expect(yield* second.answer()).toBe("taken");
    answered();
    yield* Fiber.join(asking);
  }));

  // @spec INV-WF-102
  it.effect("is not decided while another worker hangs in its turn, but its own agents go on", () => Effect.gen(function* () {
    const { folder, worker } = workers({ gpu: 1, agent: 1 });
    writeFileSync(join(folder, `${process.pid}-hangs.json`), JSON.stringify({ renewedAtMs: 1, askedAtMs: 1, running: [], waiting: [] }));
    // What it takes is not known yet, so this one offers its control plane nothing that might be gone.
    expect(yield* claim(worker(0))).toEqual(["agent"]);
    const step = taking(worker(0), ["gpu"], true);
    expect(yield* taking(worker(0), ["agent"]).answer()).toBe("taken");
    expect(step.settled()).toBe(false);
    yield* step.interrupt();
  }));

  // @spec INV-WF-099
  it.effect("is reported as what is left of it for this worker", () => Effect.gen(function* () {
    const { worker } = workers({ gpu: 1 }, { gpu: 2, render: 2 });
    yield* taking(worker(0), ["gpu"]).answer();
    clock.atMs = 15_000;
    worker(1).look(busy);
    expect(worker(1).report()).toMatchObject([{ name: "gpu", limit: 0, running: 0 }, { name: "render", limit: 2 }]);
    expect(worker(1).limit()).toBe(2);
    worker(1).look(roomy);
    expect(worker(1).report()).toMatchObject([{ name: "gpu", limit: 1, running: 0 }, { name: "render", limit: 2 }]);
    expect(worker(1).limit()).toBe(3);
  }));
});
