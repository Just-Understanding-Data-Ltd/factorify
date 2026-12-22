import { describe, expect, it } from "vitest";
import {
  BACK_OFF_MS,
  type HostLoad,
  initialResourceState,
  mayStart,
  memoryPressure,
  nextResourceState,
  nextToStart,
  OVERDUE_AFTER_MS,
  resourceKey,
  type ResourceState,
  type WaitingTask,
} from "./resource-plan";
import { type WorkerQueue, workerQueue } from "./worker-queues";

const idle: HostLoad = { ramFreeGb: 80, ramTotalGb: 128, swapUsedMb: 0, cpuBusy: 0.1, gpuBusy: 0 };
/** A host whose GPU has 24 GB of its own. */
const withGpu: HostLoad = { ...idle, gpuMemoryFull: 0.1, gpuMemoryTotalGb: 24 };
const LOOK_MS = 15_000;

/** What a worker does with the plan: tasks come, wait, start and end, and it looks at the host now and then. */
const worker = (...queues: ReadonlyArray<WorkerQueue>) => {
  const resources = new Map<string, { readonly queues: ReadonlyArray<WorkerQueue>; state: ResourceState }>(
    queues.map((queue) => {
      const members = queues.filter((each) => resourceKey(each) === resourceKey(queue));
      return [resourceKey(queue), { queues: members, state: initialResourceState(members) }];
    }),
  );
  const limitOf = (queue: WorkerQueue) => resources.get(resourceKey(queue))?.state.limit ?? 0;
  interface Task extends WaitingTask {
    readonly id: string;
  }
  let atMs = 0;
  let load: HostLoad = idle;
  const running: Array<Task> = [];
  const waiting: Array<Task> = [];
  const now = () => ({ running: running.flatMap((task) => task.queues), limitOf, load, atMs });
  const startAll = () => {
    for (let next = nextToStart(waiting, now()); next !== undefined; next = nextToStart(waiting, now())) {
      waiting.splice(waiting.indexOf(next), 1);
      running.push(next);
    }
  };
  return {
    now,
    running: () => running.map(({ id }) => id),
    waiting: () => waiting.map(({ id }) => id),
    tasks: { running, waiting },
    limitOf,
    ask: (id: string, ...wanted: ReadonlyArray<WorkerQueue>) => {
      waiting.push({ id, queues: wanted, sinceMs: atMs });
      startAll();
    },
    end: (id: string) => {
      running.splice(running.findIndex((task) => task.id === id), 1);
      startAll();
    },
    /** Time passes, and the worker looks at the host. */
    look: (given: HostLoad = load, afterMs = LOOK_MS, rateLimited = false) => {
      atMs += afterMs;
      load = given;
      for (const [, resource] of resources) {
        const held = now().running.filter((queue) => resource.queues.includes(queue)).length;
        resource.state = nextResourceState(resource.queues, resource.state, { running: held, load, rateLimited, atMs });
      }
      startAll();
    },
  };
};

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

  // @spec INV-WF-032, INV-WF-060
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

  it("starts with every agent, two tasks for the processor and one for the GPU", () => {
    expect([[agent], [render, cut], [gpu, film]].map((queues) => initialResourceState(queues).limit)).toEqual([8, 2, 1]);
  });
});

describe("whatever comes and goes", () => {
  /** The same numbers every time, so that a failure can be repeated. */
  const numbers = (seed: number) => {
    let state = seed;
    return (below: number) => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return Math.floor((state / 2 ** 32) * below);
    };
  };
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
