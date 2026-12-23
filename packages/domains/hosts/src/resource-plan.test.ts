import { describe, expect, it } from "vitest";
import {
  BACK_OFF_MS,
  hasOwnRoom,
  type HostLoad,
  initialResourceState,
  mayStart,
  memoryPressure,
  nextResourceState,
  nextToStart,
  othersQueue,
  OVERDUE_AFTER_MS,
  resourceKey,
  type ResourceState,
  SHOWN_AFTER_MS,
  type WaitingTask,
} from "./resource-plan";
import { type WorkerQueue, workerQueue } from "./worker-queues";

const idle: HostLoad = { ramFreeGb: 80, ramTotalGb: 128, swapUsedMb: 0, cpuBusy: 0.1, gpuBusy: 0 };
/** A host whose GPU has 24 GB of its own. */
const withGpu: HostLoad = { ...idle, gpuMemoryFull: 0.1, gpuMemoryTotalGb: 24 };
const LOOK_MS = 15_000;

interface Task extends WaitingTask {
  readonly id: string;
  startedMs?: number;
}
/** What the other workers of its machine see of one. */
interface OtherDesk {
  readonly queues: ReadonlyArray<WorkerQueue>;
  readonly tasks: { readonly running: ReadonlyArray<Task>; readonly waiting: ReadonlyArray<Task> };
  readonly waitsForOthers: () => ReadonlyArray<WaitingTask>;
  readonly startNext: () => boolean;
}

/**
 * What the workers of one machine do with the plan: tasks come, wait, start and end, and each worker looks at
 * the host now and then. After each deed the worker it was done to goes first, as it is the first to know.
 */
const machine = (...workers: ReadonlyArray<ReadonlyArray<WorkerQueue>>) => {
  const clock = { atMs: 0 };
  /** What the others are told of a task. */
  const told = (queues: ReadonlyArray<WorkerQueue>) => queues.filter(({ resource }) => resource !== "provider").map(othersQueue);
  const makeDesk = (queues: ReadonlyArray<WorkerQueue>) => {
    const resources = new Map<string, { readonly queues: ReadonlyArray<WorkerQueue>; state: ResourceState }>(
      queues.map((queue) => {
        const members = queues.filter((each) => resourceKey(each) === resourceKey(queue));
        return [resourceKey(queue), { queues: members, state: initialResourceState(members) }];
      }),
    );
    const limitOf = (queue: WorkerQueue) => resources.get(resourceKey(queue))?.state.limit ?? 0;
    const running: Array<Task> = [];
    const waiting: Array<Task> = [];
    const view: { load: HostLoad } = { load: idle };
    const own = () => ({ running: running.flatMap((task) => task.queues), limitOf, load: view.load, atMs: clock.atMs });
    const others = (): ReadonlyArray<OtherDesk> => desks.filter((each) => each.queues !== queues);
    const now = () => ({ ...own(), running: [...own().running, ...others().flatMap(({ tasks }) => tasks.running.flatMap((task) => told(task.queues)))] });
    const line = (): ReadonlyArray<WaitingTask> =>
      [...waiting, ...others().flatMap((each) => each.waitsForOthers())].sort((a, b) => a.sinceMs - b.sinceMs);
    /** Starts one task, if one may, and answers whether it did. */
    const startNext = (): boolean => {
      const next = nextToStart(line(), now());
      const task = waiting.find((each) => each === next);
      if (task === undefined) return false;
      waiting.splice(waiting.indexOf(task), 1);
      task.startedMs = clock.atMs;
      running.push(task);
      started.push(task);
      return true;
    };
    /** Every worker looks again after a while, but this one is always quicker than the others. */
    const startAll = () => {
      for (let mayGoOn = true; mayGoOn; ) mayGoOn = startNext() || others().some((each) => each.startNext());
    };
    return {
      queues,
      now,
      startNext,
      running: () => running.map(({ id }) => id),
      waiting: () => waiting.map(({ id }) => id),
      /** Those that wait for nothing of their own worker's, as the others are told of them. */
      waitsForOthers: () =>
        waiting.flatMap((task) => (told(task.queues).length > 0 && hasOwnRoom(task.queues, own()) ? [{ queues: told(task.queues), sinceMs: task.sinceMs }] : [])),
      tasks: { running, waiting },
      limitOf,
      ask: (id: string, ...wanted: ReadonlyArray<WorkerQueue>) => {
        waiting.push({ id, queues: wanted, sinceMs: clock.atMs });
        startAll();
      },
      end: (id: string) => {
        running.splice(running.findIndex((task) => task.id === id), 1);
        startAll();
      },
      /** Time passes, and the worker looks at the host. */
      look: (given: HostLoad = view.load, afterMs = LOOK_MS, rateLimited = false) => {
        clock.atMs += afterMs;
        view.load = given;
        const onGpu = (tasks: ReadonlyArray<Task>) => tasks.filter((task) => task.queues.some(({ resource }) => resource === "gpu"));
        const othersOnGpu = onGpu(others().flatMap(({ tasks }) => tasks.running));
        const lastStartMs = Math.max(...[...onGpu(running), ...othersOnGpu].map(({ startedMs = 0 }) => startedMs));
        for (const [key, resource] of resources) {
          const held = own().running.filter((queue) => resource.queues.includes(queue)).length;
          const beside = key === "gpu" ? { othersRunning: othersOnGpu.length, lastStartMs } : {};
          resource.state = nextResourceState(resource.queues, resource.state, { running: held, ...beside, load: view.load, rateLimited, atMs: clock.atMs });
        }
        startAll();
      },
    };
  };
  /** Every task that ever started, in that order. */
  const started: Array<Task> = [];
  const desks: ReadonlyArray<ReturnType<typeof makeDesk>> = workers.map(makeDesk);
  const desk = (index: number) => {
    const found = desks[index];
    if (found === undefined) throw new Error(`There is no worker ${index}`);
    return found;
  };
  return { desk, desks, started, pass: (ms: number) => void (clock.atMs += ms) };
};
/** A machine with one worker. */
const worker = (...queues: ReadonlyArray<WorkerQueue>) => machine(queues).desk(0);

describe("memory pressure", () => {
  it("ignores old swap while plenty of memory is free, and counts it when it is not", () => {
    expect(memoryPressure({ ramFreeGb: 61.6, ramTotalGb: 128, swapUsedMb: 6596 })).toBe("healthy");
    expect(memoryPressure({ ramFreeGb: 24, ramTotalGb: 128, swapUsedMb: 6596 })).toBe("congested");
    expect(memoryPressure({ ramFreeGb: 24, ramTotalGb: 128, swapUsedMb: 0 })).toBe("warm");
    expect(memoryPressure({ ramFreeGb: 12, ramTotalGb: 128, swapUsedMb: 0 })).toBe("congested");
  });
});

describe("memory pressure on a smaller host", () => {
  it.each([
    [20, "healthy"],
    [6, "warm"],
    [3, "congested"],
  ])("with %d of 30 GB free is %s", (ramFreeGb, pressure) => {
    expect(memoryPressure({ ramFreeGb, ramTotalGb: 30, swapUsedMb: 0 })).toBe(pressure);
  });
});

describe("two GPU queues on one GPU", () => {
  const film = workerQueue("film", { slots: 2, resource: "gpu" });
  const thumb = workerQueue("thumb", { slots: 4, resource: "gpu" });

  // @spec INV-WF-032, INV-WF-060
  it("let one more task in for each reading that shows room, whichever queue it is of", () => {
    const { ask, look, running } = worker(film, thumb);
    look({ ...idle, gpuBusy: 0.2 });
    ask("film 1", film);
    ask("thumb 1", thumb);
    ask("film 2", film);
    expect(running()).toEqual(["film 1"]);
    look();
    expect(running()).toEqual(["film 1", "thumb 1"]);
    look();
    expect(running()).toEqual(["film 1", "thumb 1", "film 2"]);
  });

  // @spec INV-WF-099
  it("let none in by a reading from before the last task could show in it, also when that is the worker's own", () => {
    const { ask, look, running } = worker(film, thumb);
    ask("film 1", film);
    ask("thumb 1", thumb);
    // Its model is still loading: the GPU looks idle.
    look(idle, SHOWN_AFTER_MS - 1);
    expect(running()).toEqual(["film 1"]);
    look(idle, 1);
    expect(running()).toEqual(["film 1", "thumb 1"]);
  });

  // @spec INV-WF-032, INV-WF-060, INV-WF-099
  it("let none in while the GPU is busy, but what ends makes room for the next at once", () => {
    const { ask, look, running, end } = worker(film, thumb);
    ask("film 1", film);
    ask("thumb 1", thumb);
    ask("thumb 2", thumb);
    look({ ...idle, gpuBusy: 0.3 });
    look({ ...idle, gpuBusy: 0.95 });
    expect(running()).toEqual(["film 1", "thumb 1"]);
    end("film 1");
    expect(running()).toEqual(["thumb 1", "thumb 2"]);
  });

  // @spec INV-WF-060
  it("do not remember room there once was: after a pause the first task runs alone again", () => {
    const { ask, look, running, end } = worker(film, thumb);
    for (const id of ["1", "2", "3"]) ask(id, thumb);
    look();
    look();
    expect(running()).toHaveLength(3);
    for (const id of ["1", "2", "3"]) end(id);
    look();
    ask("film 1", film);
    ask("film 2", film);
    expect(running()).toEqual(["film 1"]);
  });
});

describe("the memory that tasks say they take", () => {
  const film = workerQueue("film", { slots: 3, resource: "gpu", memoryGb: 16 });
  const thumb = workerQueue("thumb", { slots: 4, resource: "gpu", memoryGb: 4 });
  const render = workerQueue("render", { slots: 4, resource: "general", memoryGb: 30 });

  // @spec INV-WF-061
  it("is counted: a small task goes in beside a big one that another big one cannot join", () => {
    const { ask, look, running } = worker(film, thumb);
    // The big task fills the GPU's memory by two thirds, which is known and no reason to stop.
    look({ ...withGpu, gpuMemoryFull: 0.7 });
    ask("film 1", film);
    ask("film 2", film);
    ask("thumb 1", thumb);
    ask("thumb 2", thumb);
    look();
    expect(running()).toEqual(["film 1", "thumb 1"]);
    look();
    // 16 + 4 + 4 is more than 24 GB leaves for use.
    expect(running()).toEqual(["film 1", "thumb 1"]);
  });

  // @spec INV-WF-061
  it("is the host's where the GPU has none of its own, less what the host keeps free", () => {
    const big = workerQueue("big", { slots: 2, resource: "gpu", memoryGb: 60 });
    const { ask, look, running } = worker(big, render);
    look();
    ask("big 1", big);
    ask("render 1", render);
    ask("render 2", render);
    look();
    // Of 128 GB, 32 stay free: 60 + 30 fit, and another 30 do not.
    expect(running()).toEqual(["big 1", "render 1"]);
  });

  // @spec INV-WF-061
  it("is judged by the reading as soon as one task has not said", () => {
    const small = workerQueue("small", { slots: 4, resource: "gpu" });
    const { ask, look, running } = worker(film, small);
    ask("film 1", film);
    ask("small 1", small);
    look({ ...withGpu, gpuMemoryFull: 0.7 });
    expect(running()).toEqual(["film 1"]);
    look({ ...withGpu, gpuMemoryFull: 0.5 });
    expect(running()).toEqual(["film 1", "small 1"]);
  });

  // @spec INV-WF-062
  it("does not keep a task waiting for ever that could never fit: it runs alone", () => {
    const huge = workerQueue("huge", { slots: 1, resource: "gpu", memoryGb: 48 });
    const { ask, look, running, end } = worker(huge, thumb);
    look(withGpu);
    ask("thumb 1", thumb);
    ask("huge 1", huge);
    look();
    look();
    expect(running()).toEqual(["thumb 1"]);
    end("thumb 1");
    expect(running()).toEqual(["huge 1"]);
    ask("thumb 2", thumb);
    look();
    expect(running()).toEqual(["huge 1"]);
  });
});

describe("a task that is passed over", () => {
  const film = workerQueue("film", { slots: 1, resource: "gpu", memoryGb: 20 });
  const thumb = workerQueue("thumb", { slots: 4, resource: "gpu", memoryGb: 4 });
  const agent = workerQueue("agent", 1);

  /** Small tasks that never stop coming, two at a time, until `id` runs. Answers how long that took. */
  const runsAfter = ({ ask, end, look, running, now }: ReturnType<typeof worker>, id: string) => {
    const from = now().atMs;
    for (let n = 0; n < 200 && !running().includes(id); n += 1) {
      ask(`thumb ${n}`, thumb);
      const [oldest] = running().filter((name) => name.startsWith("thumb"));
      if (n > 1 && oldest !== undefined) end(oldest);
      look();
    }
    return now().atMs - from;
  };

  // @spec INV-WF-062
  it("lets smaller ones by for a while, and then they wait until it fits", () => {
    const desk = worker(film, thumb);
    desk.look(withGpu);
    desk.ask("thumb a", thumb);
    desk.look();
    desk.ask("film", film);
    const waited = runsAfter(desk, "film");
    expect(waited).toBeGreaterThanOrEqual(OVERDUE_AFTER_MS);
    expect(waited).toBeLessThan(OVERDUE_AFTER_MS + 6 * LOOK_MS);
  });

  // @spec INV-WF-062
  it("does not stop the others while it waits for a slot of its own queue", () => {
    const small = workerQueue("small", { slots: 1, resource: "gpu", memoryGb: 4 });
    const { ask, look, running, end } = worker(small, thumb);
    look(withGpu);
    ask("small 1", small);
    ask("small 2", small);
    look(withGpu, OVERDUE_AFTER_MS);
    ask("thumb 1", thumb);
    look();
    expect(running()).toEqual(["small 1", "thumb 1"]);
    end("small 1");
    expect(running()).toEqual(["thumb 1", "small 2"]);
  });

  // @spec INV-WF-062, INV-WF-031
  it("gets all the queues it needs in turn, and leaves the GPU to others until it has the rest", () => {
    const { ask, look, running, end } = worker(agent, thumb);
    look(withGpu);
    ask("draft 1", agent);
    ask("both", agent, thumb);
    look(withGpu, OVERDUE_AFTER_MS);
    for (const id of ["thumb 1", "thumb 2"]) ask(id, thumb);
    look();
    // It cannot have an agent yet, so the GPU is not kept for it.
    expect(running()).toEqual(["draft 1", "thumb 1", "thumb 2"]);
    look({ ...withGpu, gpuBusy: 0.95 });
    ask("draft 2", agent);
    ask("thumb 3", thumb);
    end("draft 1");
    end("thumb 1");
    // Now both are kept for it: the agent's slot is free, and a new task may take neither.
    expect(running()).toEqual(["thumb 2", "both"]);
  });

  // @spec INV-WF-062
  it("keeps its turn also while its run waits on the control plane", () => {
    const away = { queues: [film], sinceMs: 0, isAway: true };
    const view = { running: [thumb], limitOf: () => 3, load: withGpu };
    expect(nextToStart([away], { ...view, atMs: 0 })).toBeUndefined();
    expect(mayStart([thumb], { ...view, atMs: 0, ahead: [away] })).toBe(true);
    expect(mayStart([thumb], { ...view, atMs: OVERDUE_AFTER_MS, ahead: [away] })).toBe(false);
  });
});

describe("a GPU that cannot be read", () => {
  // @spec INV-WF-063
  it("runs one task after the other", () => {
    const gpu = workerQueue("gpu", 3);
    const { ask, look, running, end } = worker(gpu);
    ask("1", gpu);
    ask("2", gpu);
    for (let n = 0; n < 5; n += 1) look({ ...idle, gpuBusy: undefined });
    expect(running()).toEqual(["1"]);
    end("1");
    expect(running()).toEqual(["2"]);
  });
});

describe("a resource that is full", () => {
  const gpu = workerQueue("gpu", 8);
  const film = workerQueue("film", { slots: 2, resource: "gpu" });
  const render = workerQueue("render", 4);
  const cut = workerQueue("cut", 4);
  const agent = workerQueue("agent", 8);
  const other = workerQueue("media:sound", 8);
  const fill = (desk: ReturnType<typeof worker>, queue: WorkerQueue, count: number) => {
    for (let n = 0; n < count; n += 1) desk.ask(`${queue.name} ${n}`, queue);
  };

  // @spec INV-WF-032
  it("takes half as many tasks in all, waits a minute, and then climbs again", () => {
    const desk = worker(gpu, film);
    fill(desk, gpu, 8);
    for (let n = 0; n < 3; n += 1) desk.look({ ...withGpu, gpuMemoryFull: 0.5 });
    expect(desk.running()).toHaveLength(4);
    desk.look({ ...withGpu, gpuMemoryFull: 0.97 });
    expect(desk.limitOf(film)).toBe(2);
    // The same burst does not halve it twice, and room does not raise it at once.
    desk.look({ ...withGpu, gpuMemoryFull: 0.97 });
    for (const id of ["gpu 0", "gpu 1", "gpu 2"]) desk.end(id);
    desk.look({ ...withGpu, gpuMemoryFull: 0.3 });
    expect(desk.running()).toHaveLength(2);
    desk.look({ ...withGpu, gpuMemoryFull: 0.3 }, BACK_OFF_MS);
    expect(desk.running()).toHaveLength(3);
  });

  // @spec INV-WF-032, INV-WF-060
  it("follows on the GPU what runs there: one more when there is room, but not before the minute is over, and no more when there is not", () => {
    const next = (state: ResourceState, running: number, load: HostLoad, atMs: number) => nextResourceState([gpu], state, { running, load, rateLimited: false, atMs });
    const halved = next({ limit: 5, holdUntilMs: 0 }, 4, { ...withGpu, gpuMemoryFull: 0.97 }, 0);
    expect(halved).toEqual({ limit: 2, holdUntilMs: BACK_OFF_MS });
    expect(next(halved, 4, withGpu, BACK_OFF_MS - 1)).toEqual(halved);
    // Within the minute too, those that have ended leave no room that no reading has shown.
    expect(next(halved, 1, { ...withGpu, gpuBusy: 0.9 }, BACK_OFF_MS - 1)).toEqual({ limit: 1, holdUntilMs: BACK_OFF_MS });
    expect(next({ limit: 5, holdUntilMs: 0 }, 0, { ...withGpu, ramFreeGb: 10 }, 0).limit).toBe(1);
    const after = next(halved, 4, withGpu, BACK_OFF_MS);
    expect(after.limit).toBe(5);
    // Falling to what runs is not being full, so it holds nothing back.
    expect(next(after, 1, { ...withGpu, gpuBusy: 0.9 }, BACK_OFF_MS)).toEqual({ limit: 1, holdUntilMs: BACK_OFF_MS });
    expect(next(after, 8, withGpu, BACK_OFF_MS).limit).toBe(8);
  });

  // @spec INV-WF-032
  it("rises one at a time for the processor, only while every place is taken, and falls when it is full", () => {
    const desk = worker(render, cut);
    fill(desk, render, 1);
    desk.look();
    expect(desk.limitOf(render)).toBe(2);
    fill(desk, cut, 4);
    desk.look();
    expect(desk.running()).toEqual(["render 0", "cut 0", "cut 1"]);
    desk.look({ ...idle, cpuBusy: 0.97 });
    expect(desk.limitOf(cut)).toBe(1);
  });

  // @spec INV-WF-032
  it("is one provider's own: another one's limit stays, and so does the processor's", () => {
    const refused = nextResourceState([agent], initialResourceState([agent]), { running: 8, load: idle, rateLimited: true, atMs: 1_000 });
    expect(refused).toEqual({ limit: 4, holdUntilMs: 1_000 + BACK_OFF_MS });
    // The eight still run a minute later, and that is no reason to take eight again.
    expect(nextResourceState([agent], refused, { running: 8, load: idle, rateLimited: false, atMs: 1_000 + BACK_OFF_MS }).limit).toBe(5);
    expect(resourceKey(agent)).not.toBe(resourceKey(other));
    expect(nextResourceState([render], { limit: 4, holdUntilMs: 0 }, { running: 4, load: idle, rateLimited: true, atMs: 1_000 }).limit).toBe(4);
  });

  // @spec INV-WF-032, INV-WF-063
  it("falls for every resource when the host's memory runs out, but never below one", () => {
    const load = { ...idle, ramFreeGb: 10 };
    for (const queue of [render, agent, gpu]) {
      expect(nextResourceState([queue], { limit: 2, holdUntilMs: 0 }, { running: 2, load, rateLimited: false, atMs: 0 }).limit).toBe(1);
      expect(nextResourceState([queue], { limit: 1, holdUntilMs: 0 }, { running: 1, load, rateLimited: false, atMs: 0 }).limit).toBe(1);
    }
  });

  // @spec INV-WF-063
  it("still runs one task of a provider's queue that asks for more memory than the host has", () => {
    const big = workerQueue("agent", { slots: 2, resource: "provider", memoryGb: 16 });
    const load = { ...idle, ramFreeGb: 6, ramTotalGb: 8 };
    expect(mayStart([big], { running: [], limitOf: () => 2, load, atMs: 0, ahead: [] })).toBe(true);
  });

  it("starts with every agent, two tasks for the processor and one for the GPU", () => {
    expect([[agent], [render, cut], [gpu, film]].map((queues) => initialResourceState(queues).limit)).toEqual([8, 2, 1]);
  });
});

describe("a GPU that several workers of one machine share", () => {
  const train = workerQueue("train", { slots: 1, resource: "gpu" });
  const film = workerQueue("film", { slots: 1, resource: "gpu", memoryGb: 16 });
  const thumb = workerQueue("thumb", { slots: 4, resource: "gpu", memoryGb: 2 });

  // @spec INV-WF-099
  it("runs one task of all their queues, until a reading shows room beside it", () => {
    const { desk } = machine([train], [thumb]);
    const [one, two] = [desk(0), desk(1)];
    one.ask("one 1", train);
    two.ask("two 1", thumb);
    one.look({ ...idle, gpuBusy: 0.95 });
    two.look({ ...idle, gpuBusy: 0.95 });
    expect([one.running(), two.running()]).toEqual([["one 1"], []]);
    two.look({ ...idle, gpuBusy: 0.4 });
    expect(two.running()).toEqual(["two 1"]);
  });

  // @spec INV-WF-099
  it("has the slots of a queue once, however idle it looks while the first task still loads its model", () => {
    const { desk } = machine([train], [train, thumb]);
    const [one, two] = [desk(0), desk(1)];
    one.ask("one 1", train);
    two.ask("two 1", train);
    two.ask("thumb 1", thumb);
    for (let n = 0; n < 3; n += 1) two.look(idle);
    expect([one.running(), two.running(), two.waiting()]).toEqual([["one 1"], ["thumb 1"], ["two 1"]]);
    one.end("one 1");
    expect(two.running()).toEqual(["thumb 1", "two 1"]);
  });

  // @spec INV-WF-030, INV-WF-099
  it("has as many slots for a queue as the worker with the most gives it, and each worker keeps to its own number", () => {
    const [few, many] = [workerQueue("still", { slots: 1, resource: "gpu" }), workerQueue("still", { slots: 2, resource: "gpu" })];
    const { desk, pass } = machine([few], [many]);
    const [one, two] = [desk(0), desk(1)];
    two.ask("many 1", many);
    one.ask("few 1", few);
    one.look();
    expect([one.running(), two.running()]).toEqual([["few 1"], ["many 1"]]);
    pass(10);
    one.ask("few 2", few);
    pass(10);
    two.ask("many 2", many);
    two.ask("many 3", many);
    // One slot of two is free again, but not for the one that waited longest: its own worker has only the one it uses.
    two.end("many 1");
    for (let n = 0; n < 3; n += 1) two.look();
    expect([one.waiting(), two.running(), two.waiting()]).toEqual([["few 2"], ["many 2"], ["many 3"]]);
    one.end("few 1");
    expect([one.running(), two.running()]).toEqual([["few 2"], ["many 2"]]);
  });

  // @spec INV-WF-099
  it("goes by the larger number of slots only while a task of the worker that has it runs there", () => {
    const [few, many] = [workerQueue("still", { slots: 1, resource: "gpu" }), workerQueue("still", { slots: 2, resource: "gpu" })];
    const { desk } = machine([few], [many], [few]);
    const [one, two, three] = [desk(0), desk(1), desk(2)];
    one.ask("one 1", few);
    three.ask("three 1", few);
    // The second worker has nothing to do, so nobody can know of its two slots.
    for (let n = 0; n < 2; n += 1) three.look();
    expect(three.running()).toEqual([]);
    two.ask("two 1", many);
    two.look();
    expect(two.running()).toEqual(["two 1"]);
    one.end("one 1");
    three.look();
    expect([two.running(), three.running()]).toEqual([["two 1"], ["three 1"]]);
  });

  // @spec INV-WF-099
  it("goes to the next in line as soon as it is free, whichever worker that is", () => {
    const { desk } = machine([train], [train]);
    const [one, two] = [desk(0), desk(1)];
    one.ask("one 1", train);
    two.ask("two 1", train);
    one.end("one 1");
    expect(two.running()).toEqual(["two 1"]);
  });

  // @spec INV-WF-099
  it("has room for a worker with one slot beside the four of another", () => {
    const { desk } = machine([thumb], [train]);
    const [many, single] = [desk(0), desk(1)];
    for (const id of ["1", "2", "3", "4"]) many.ask(id, thumb);
    for (let n = 0; n < 4; n += 1) many.look();
    expect(many.running()).toHaveLength(4);
    single.ask("single 1", train);
    single.ask("single 2", train);
    expect(single.running()).toEqual([]);
    single.look();
    single.look();
    // The four of another queue leave its one slot alone, and that is still all it has.
    expect([single.running(), single.waiting()]).toEqual([["single 1"], ["single 2"]]);
  });

  // @spec INV-WF-099
  it("is not judged by a reading from before the other worker's task could show in it", () => {
    const { desk } = machine([train], [thumb]);
    const [one, two] = [desk(0), desk(1)];
    one.ask("one 1", train);
    two.ask("two 1", thumb);
    // The other's model is still loading: the GPU looks idle.
    two.look(idle, SHOWN_AFTER_MS - 1);
    expect(two.running()).toEqual([]);
    two.look(idle, 1);
    expect(two.running()).toEqual(["two 1"]);
  });

  // @spec INV-WF-100
  it("has its memory counted over all of them", () => {
    const still = workerQueue("still", { slots: 1, resource: "gpu", memoryGb: 16 });
    const { desk } = machine([film], [still, thumb]);
    const [one, two] = [desk(0), desk(1)];
    one.ask("film 1", film);
    two.ask("still 1", still);
    two.ask("thumb 1", thumb);
    two.look(withGpu);
    // 16 + 16 is more than the GPU's 24 GB, and 16 + 2 is not.
    expect([two.running(), two.waiting()]).toEqual([["thumb 1"], ["still 1"]]);
  });
});

describe("the other resources of a machine with several workers", () => {
  const render = workerQueue("render", { slots: 4, resource: "general", memoryGb: 30 });
  const cut = workerQueue("cut", { slots: 4, resource: "general", memoryGb: 5 });
  const film = workerQueue("film", { slots: 1, resource: "gpu", memoryGb: 60 });
  const agent = workerQueue("agent", { slots: 2, resource: "provider", memoryGb: 20 });

  // @spec INV-WF-100
  it("share the host's memory between general tasks, but not how many there may be", () => {
    const { desk } = machine([render], [render, cut]);
    const [one, two] = [desk(0), desk(1)];
    for (const id of ["render 1", "render 2"]) one.ask(id, render);
    one.look();
    two.look();
    expect(one.running()).toEqual(["render 1", "render 2"]);
    two.ask("render 3", render);
    two.ask("render 4", render);
    two.ask("cut 1", cut);
    // Of 128 GB, 32 stay free. The other's two are no reason to start fewer than its own limit of two.
    expect([two.running(), two.waiting()]).toEqual([["render 3", "cut 1"], ["render 4"]]);
  });

  // @spec INV-WF-100
  it("count what the GPU's tasks of other workers take of the host's memory", () => {
    const { desk } = machine([film], [render]);
    const [one, two] = [desk(0), desk(1)];
    two.look();
    one.ask("film 1", film);
    two.ask("render 1", render);
    two.ask("render 2", render);
    expect([two.running(), two.waiting()]).toEqual([["render 1"], ["render 2"]]);
    one.end("film 1");
    expect(two.running()).toEqual(["render 1", "render 2"]);
  });

  // @spec INV-WF-100
  it("leave a provider's queue to its own worker", () => {
    const { desk } = machine([film, render], [agent]);
    const [one, two] = [desk(0), desk(1)];
    one.look();
    one.ask("film 1", film);
    one.ask("render 1", render);
    two.look();
    for (const id of ["agent 1", "agent 2", "agent 3"]) two.ask(id, agent);
    expect(two.running()).toEqual(["agent 1", "agent 2"]);
  });
});

describe("the line of a machine with several workers", () => {
  const gpu = workerQueue("gpu", 1);
  const film = workerQueue("film", { slots: 1, resource: "gpu", memoryGb: 20 });
  const thumb = workerQueue("thumb", { slots: 4, resource: "gpu", memoryGb: 4 });
  const agent = workerQueue("agent", 1);

  // @spec INV-WF-101
  it("is one: whoever frees the GPU leaves it to a task of another worker that has waited longer", () => {
    const { desk, pass } = machine([gpu], [gpu]);
    const [one, two] = [desk(0), desk(1)];
    one.ask("one 1", gpu);
    pass(10);
    two.ask("two 1", gpu);
    pass(10);
    one.ask("one 2", gpu);
    pass(10);
    two.ask("two 2", gpu);
    one.end("one 1");
    expect([one.running(), two.running()]).toEqual([[], ["two 1"]]);
    two.end("two 1");
    expect([one.running(), two.running()]).toEqual([["one 2"], []]);
    one.end("one 2");
    expect(two.running()).toEqual(["two 2"]);
  });

  // @spec INV-WF-101
  it("does not wait for a task of another worker that could not start", () => {
    const { desk, pass } = machine([thumb], [film], [agent, gpu]);
    const [small, big, both] = [desk(0), desk(1), desk(2)];
    for (const each of [small, big, both]) each.look(withGpu);
    small.ask("thumb 1", thumb);
    small.ask("thumb 2", thumb);
    small.look();
    expect(small.running()).toHaveLength(2);
    // One is too large to go beside the others, and the other one waits for an agent of its own worker.
    big.ask("film 1", film);
    both.ask("draft", agent);
    both.ask("both", agent, gpu);
    pass(1_000);
    small.ask("thumb 3", thumb);
    small.end("thumb 1");
    expect([small.running(), big.running(), both.running()]).toEqual([["thumb 2", "thumb 3"], [], ["draft"]]);
  });

  // @spec INV-WF-062, INV-WF-101
  it("keeps the room for one that has waited too long, whichever worker's it is", () => {
    const { desk, pass } = machine([thumb], [film]);
    const [small, big] = [desk(0), desk(1)];
    small.look(withGpu);
    small.ask("thumb 1", thumb);
    small.look();
    small.ask("thumb 2", thumb);
    big.look(withGpu);
    big.ask("film 1", film);
    small.ask("thumb 3", thumb);
    small.end("thumb 1");
    expect(small.running()).toEqual(["thumb 2", "thumb 3"]);
    pass(OVERDUE_AFTER_MS);
    small.ask("thumb 4", thumb);
    small.end("thumb 2");
    small.look();
    expect([small.running(), big.running()]).toEqual([["thumb 3"], []]);
    small.end("thumb 3");
    expect([small.running(), big.running()]).toEqual([[], ["film 1"]]);
  });

  // @spec INV-WF-101
  it("lets nothing onto the GPU beside one of another worker that is about to start, and holds nothing else up", () => {
    const cut = workerQueue("cut", { slots: 2, resource: "general", memoryGb: 10 });
    const theirs = { queues: [othersQueue(thumb)], sinceMs: 0 };
    const theirCut = { queues: [othersQueue(cut)], sinceMs: 1 };
    const [small, draft] = [{ queues: [thumb], sinceMs: 2 }, { queues: [agent], sinceMs: 3 }];
    // This worker's reading leaves room for two, and the other's may leave it for one.
    const now = { running: [], limitOf: () => 2, load: withGpu, atMs: 1_000 };
    expect(nextToStart([theirs, theirCut, small], now)).toBeUndefined();
    expect(nextToStart([theirs, theirCut, small, draft], now)).toBe(draft);
    expect(nextToStart([theirCut, small], { ...now, running: [othersQueue(thumb)] })).toBe(small);
  });

  // @spec INV-WF-101
  it("tells the others only of a task that waits for nothing of its own worker's", () => {
    const now = { running: [agent, othersQueue(film)], limitOf: () => 1, load: withGpu, atMs: 0 };
    expect(hasOwnRoom([gpu], now)).toBe(true);
    expect(hasOwnRoom([gpu], { ...now, running: [othersQueue(gpu)] })).toBe(true);
    expect(hasOwnRoom([gpu], { ...now, running: [gpu] })).toBe(false);
    expect(hasOwnRoom([agent, gpu], now)).toBe(false);
    const render = workerQueue("render", 2);
    expect(hasOwnRoom([render], { ...now, running: [othersQueue(render), othersQueue(render)] })).toBe(true);
    expect(hasOwnRoom([render], { ...now, running: [render] })).toBe(false);
  });
});

/** The same numbers every time, so that a failure can be repeated. */
const numbers = (seed: number) => {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
};

describe("whatever comes and goes", () => {
  const queues = [
    workerQueue("film", { slots: 2, resource: "gpu", memoryGb: 16 }),
    workerQueue("huge", { slots: 1, resource: "gpu", memoryGb: 200 }),
    workerQueue("thumb", { slots: 3, resource: "gpu", memoryGb: 3 }),
    workerQueue("render", { slots: 3, resource: "general", memoryGb: 40 }),
    workerQueue("cut", { slots: 2, resource: "general", memoryGb: 10 }),
    workerQueue("agent", 2),
  ];

  // @spec INV-WF-030, INV-WF-061, INV-WF-062, INV-WF-063
  it.each(Array.from({ length: 40 }, (_, seed) => seed + 1))("keeps to the slots and the memory, and leaves no resource idle while its work waits (%d)", (seed) => {
    const pick = numbers(seed);
    const ownMemory = seed % 2 === 0;
    const desk = worker(...queues);
    const { tasks, now } = desk;
    const capacityGb = (queue: WorkerQueue) => (ownMemory && queue.resource === "gpu" ? 24 : 96);
    const inSameMemory = (queue: WorkerQueue) => (each: WorkerQueue) => !ownMemory || (each.resource === "gpu") === (queue.resource === "gpu");
    const known = new Set<string>();
    let longestMs = 0;

    for (let n = 0; n < 600; n += 1) {
      const deed = pick(4);
      if (deed <= 1 && tasks.waiting.length < 12) {
        const first = queues[pick(queues.length)];
        const second = pick(5) === 0 ? queues[pick(queues.length)] : first;
        if (first && second) desk.ask(`${n}`, ...new Set([first, second]));
      } else if (deed === 2 && tasks.running.length > 0) {
        desk.end(tasks.running[pick(tasks.running.length)]?.id ?? "");
      } else {
        const memory = ownMemory ? { gpuMemoryFull: pick(100) / 100, gpuMemoryTotalGb: 24 } : {};
        desk.look({ ...idle, ramFreeGb: pick(3) === 0 ? 10 : 80, cpuBusy: pick(100) / 100, gpuBusy: pick(4) === 0 ? undefined : pick(100) / 100, ...memory });
      }

      const held = now().running;
      for (const queue of queues) expect(held.filter((each) => each === queue).length).toBeLessThanOrEqual(queue.slots);
      for (const [index, task] of tasks.running.entries()) {
        if (known.has(task.id)) continue;
        known.add(task.id);
        longestMs = Math.max(longestMs, now().atMs - task.sinceMs);
        // What was running when it started: tasks are kept in the order they started.
        const before = tasks.running.slice(0, index).flatMap((each) => each.queues);
        for (const queue of task.queues) {
          if (!before.some((each) => resourceKey(each) === resourceKey(queue))) continue;
          const used = [...before, ...task.queues].filter(inSameMemory(queue)).reduce((sum, { memoryGb = 0 }) => sum + memoryGb, 0);
          if (queue.memoryGb !== undefined) expect(used).toBeLessThanOrEqual(capacityGb(queue));
        }
      }
      for (const queue of queues) {
        const isIdle = !held.some((each) => resourceKey(each) === resourceKey(queue));
        const waits = tasks.waiting.some((task) => task.queues.length === 1 && task.queues[0] === queue);
        // It may be kept for a task that has waited too long and needs more than this.
        const isKept = tasks.waiting.some((task) => task.queues.length > 1 && now().atMs - task.sinceMs >= OVERDUE_AFTER_MS);
        if (isIdle && waits && !isKept) throw new Error(`${queue.name} waits beside nothing after ${n}`);
      }
    }
    // Everything that waits gets its turn once tasks end.
    for (let n = 0; n < 200 && tasks.waiting.length + tasks.running.length > 0; n += 1) {
      desk.end(tasks.running[0]?.id ?? "");
      desk.look();
    }
    expect(desk.waiting()).toEqual([]);
  });
});

describe("whatever comes and goes on a machine with several workers", () => {
  const agent = workerQueue("agent", 2);
  const workers = [
    [workerQueue("film", { slots: 1, resource: "gpu", memoryGb: 16 }), workerQueue("render", { slots: 3, resource: "general", memoryGb: 40 }), agent],
    [workerQueue("thumb", { slots: 3, resource: "gpu", memoryGb: 3 }), workerQueue("cut", { slots: 2, resource: "general", memoryGb: 10 })],
    [workerQueue("huge", { slots: 1, resource: "gpu", memoryGb: 200 }), workerQueue("voice", { slots: 2, resource: "gpu", memoryGb: 6 }), agent],
    [workerQueue("film", { slots: 1, resource: "gpu", memoryGb: 5 }), workerQueue("thumb", { slots: 1, resource: "gpu", memoryGb: 2 }), workerQueue("render", { slots: 1, resource: "general", memoryGb: 5 })],
  ];
  // @spec INV-WF-099, INV-WF-100, INV-WF-101
  it.each(Array.from({ length: 40 }, (_, seed) => seed + 1))("shares the GPU and the memory, in one line, and leaves neither idle while work waits (%d)", (seed) => {
    const pick = numbers(seed);
    const { desks, desk, started, pass } = machine(...workers);
    const runningOn = (resource: string) =>
      desks.flatMap(({ tasks }) => tasks.running.map(({ queues }) => queues.filter((queue) => queue.resource === resource))).filter((queues) => queues.length > 0);
    const memoryOn = (resource: string) => runningOn(resource).flat().reduce((sum, { memoryGb = 0 }) => sum + memoryGb, 0);
    for (const each of desks) each.look(withGpu);
    for (let n = 0; n < 500; n += 1) {
      pass(1 + pick(3_000));
      const each = desk(pick(desks.length));
      const before = started.length;
      const deed = pick(5);
      if (deed <= 1 && each.tasks.waiting.length < 6) {
        const first = each.queues[pick(each.queues.length)];
        const second = pick(4) === 0 ? each.queues[pick(each.queues.length)] : first;
        if (first && second) each.ask(`${n}`, ...new Set([first, second]));
      } else if (deed <= 3 && each.tasks.running.length > 0) {
        each.end(each.tasks.running[pick(each.tasks.running.length)]?.id ?? "");
      } else {
        each.look({ ...withGpu, cpuBusy: pick(100) / 100, gpuBusy: pick(100) / 100, ramFreeGb: pick(4) === 0 ? 10 : 80 }, pick(LOOK_MS));
      }

      for (const { queues, tasks } of desks) {
        for (const queue of queues) expect(tasks.running.filter((task) => task.queues.includes(queue)).length).toBeLessThanOrEqual(queue.slots);
      }
      const inQueue = (wanted: string) => runningOn("gpu").flat().filter(({ name }) => name === wanted).length;
      expect([inQueue("film") <= 1, inQueue("thumb") <= 3]).toEqual([true, true]);
      // A task may be larger than all there is, and then it runs alone.
      if (runningOn("gpu").length > 1) expect(memoryOn("gpu")).toBeLessThanOrEqual(24);
      if (runningOn("general").length > 1) expect(memoryOn("general")).toBeLessThanOrEqual(96);

      const isKept = (task: Task) => task.queues.length > 1 && each.now().atMs - task.sinceMs >= OVERDUE_AFTER_MS;
      const waiting = desks.flatMap(({ tasks }) => tasks.waiting);
      const onGpuAlone = waiting.filter(({ queues }) => queues.length === 1 && queues[0]?.resource === "gpu");
      if (waiting.some(isKept)) continue;
      if (runningOn("gpu").length === 0) expect(onGpuAlone).toEqual([]);
      // On a GPU that was free, or that this deed freed, nobody went before one that had waited longer.
      const [first, ...others] = desks.flatMap(({ tasks }) => tasks.running).filter(({ queues }) => queues.some(({ resource }) => resource === "gpu"));
      if (first && others.length === 0 && started.indexOf(first) >= before) {
        expect(onGpuAlone.filter(({ sinceMs }) => sinceMs < first.sinceMs)).toEqual([]);
      }
    }
    for (let n = 0; n < 200 && desks.some(({ tasks }) => tasks.running.length > 0); n += 1) {
      for (const each of desks) {
        const [oldest] = each.tasks.running;
        if (oldest) each.end(oldest.id);
        each.look();
      }
    }
    expect(desks.flatMap((each) => each.waiting())).toEqual([]);
  });
});
