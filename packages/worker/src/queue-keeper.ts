import {
  hasOwnRoom,
  type HostLoad,
  initialResourceState,
  mayStart,
  nextResourceState,
  nextToStart,
  queueFor,
  resourceKey,
  type ResourceState,
  slotsLeft,
  type WaitingTask,
  type WorkerQueue,
  type WorkerQueueLoad,
} from "@factorify/application/control-plane/worker";
import { Deferred, Effect, type Scope, Semaphore } from "effect";
import { ALONE, type MachineShare } from "./machine-share";

/** How soon a step that waits sees that another worker of the machine has made room for it. */
const LOOK_AGAIN_MS = 1_000;
/** How long the room of a step that has ended is its run's, for the next step to go on with. */
const KEEP_MS = 1_000;
/** How long a run goes on like that, from step to step, while others wait for the room. */
const GO_ON_MS = 60 * 60_000;

/** What the control plane answers to a claim, as far as the queues go by it. */
interface ClaimAnswer {
  readonly job: object | null;
  /** What the first run in line needs, when this worker has it but had no room. */
  readonly passedOver?: ReadonlyArray<string> | undefined;
}

/** A step that asked for room. It waits, holds a slot in each of its queues, or has left. */
interface Asking extends WaitingTask {
  readonly started: Deferred.Deferred<void>;
  /** The same object for all steps of one run. */
  readonly run?: object | undefined;
}

/** What a step had that has ended, and since when its run has had it. */
interface Kept {
  readonly step: Asking;
  readonly sinceMs: number;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ResourceBucket {
  readonly queues: ReadonlyArray<WorkerQueue>;
  state: ResourceState;
  rateLimited: boolean;
}

const sameQueues = (one: ReadonlyArray<WorkerQueue>, other: ReadonlyArray<WorkerQueue>): boolean =>
  one.length === other.length && one.every((queue) => other.includes(queue));

/** Whether it takes of what the workers of a machine share. */
const isShared = ({ queues }: WaitingTask): boolean => queues.some(({ resource }) => resource !== "provider");
const isOnGpu = ({ resource }: WorkerQueue): boolean => resource === "gpu";

const buildResources = (queues: ReadonlyArray<WorkerQueue>): Map<string, ResourceBucket> => {
  const resources = new Map<string, ResourceBucket>();
  for (const queue of queues) {
    const key = resourceKey(queue);
    if (resources.has(key)) continue;
    const sharers = queues.filter((each) => resourceKey(each) === key);
    resources.set(key, { queues: sharers, state: initialResourceState(sharers), rateLimited: false });
  }
  return resources;
};

interface RunRoomDeps {
  readonly has: (capability: string) => boolean;
  readonly queuesOf: (needs: ReadonlyArray<string>) => ReadonlyArray<WorkerQueue>;
  readonly holding: Map<Asking, number>;
  readonly waiting: () => ReadonlyArray<Asking>;
  readonly ending: Deferred.Deferred<void>;
  readonly clock: () => number;
  readonly refreshOthers: () => void;
  readonly inLine: () => ReadonlyArray<WaitingTask>;
  readonly currentView: () => {
    readonly running: ReadonlyArray<WorkerQueue>;
    readonly limitOf: (queue: WorkerQueue) => number;
    readonly load: HostLoad | undefined;
    readonly atMs: number;
  };
  readonly startThoseThatMay: () => void;
  readonly leave: (step: Asking) => void;
  readonly takeRoom: (
    needs: ReadonlyArray<string>,
    wait: boolean,
    run?: object,
    onEnd?: (step: Asking) => void,
  ) => Effect.Effect<"taken" | "elsewhere", never, Scope.Scope>;
}

/** Room retention controller for a single run's sequential steps. */
const makeRunRoomHolder = (deps: RunRoomDeps) => {
  const run = {};
  const kept = new Set<Kept>();
  const letGo = (all: ReadonlyArray<Kept>): void => {
    for (const each of all) {
      clearTimeout(each.timer);
      kept.delete(each);
    }
    for (const { step } of all) deps.leave(step);
  };
  const keep = (step: Asking, sinceMs: number): void => {
    if (deps.waiting().some((each) => each.run === run && sameQueues(each.queues, step.queues))) {
      deps.leave(step);
      return;
    }
    const mine: Kept = { step, sinceMs, timer: setTimeout(() => letGo([mine]), KEEP_MS) };
    kept.add(mine);
  };
  const onEnd = (step: Asking): void => {
    const sinceMs = deps.holding.get(step);
    if (sinceMs === undefined) deps.leave(step);
    else keep(step, sinceMs);
  };
  const goOn = (needs: ReadonlyArray<string>): Kept | undefined => {
    const wanted = needs.every(deps.has) ? deps.queuesOf(needs) : [];
    const mine = [...kept].find(({ step }) => sameQueues(step.queues, wanted));
    letGo([...kept].filter((each) => each !== mine));
    if (mine === undefined) return undefined;
    clearTimeout(mine.timer);
    kept.delete(mine);
    deps.holding.delete(mine.step);
    deps.refreshOthers();
    const ahead = deps.clock() - mine.sinceMs < GO_ON_MS ? [] : deps.inLine();
    const isMine = mayStart(wanted, { ...deps.currentView(), load: undefined, ahead });
    if (isMine) deps.holding.set(mine.step, deps.clock());
    deps.startThoseThatMay();
    return isMine ? mine : undefined;
  };
  return {
    room: (needs: ReadonlyArray<string>, wait: boolean): Effect.Effect<"taken" | "elsewhere", never, Scope.Scope> =>
      Effect.suspend(() =>
        Deferred.isDoneUnsafe(deps.ending)
          ? Effect.succeed("elsewhere" as const)
          : Effect.acquireRelease(
              Effect.sync(() => goOn(needs)),
              (mine) => Effect.sync(() => mine && keep(mine.step, mine.sinceMs)),
            ).pipe(
              Effect.flatMap((mine) => (mine ? Effect.succeed("taken" as const) : deps.takeRoom(needs, wait, run, onEnd))),
              Effect.raceFirst(Effect.as(Deferred.await(deps.ending), "elsewhere" as const)),
            ),
      ),
    /** The run asks for no more. */
    end: () => letGo([...kept]),
  };
};

interface QueueKeeperOptions {
  readonly unlimited?: ReadonlyArray<string>;
  readonly missing?: ReadonlyArray<string>;
  /** Told when a resource was full and its queues may run fewer tasks for a while. */
  readonly onBackOff?: (resource: string, from: number, to: number) => void;
  readonly clock?: () => number;
  /** The other workers of this machine, which use the same GPU and memory; none when absent. */
  readonly machine?: MachineShare;
  readonly lookAgainMs?: number;
}

/**
 * What a worker's queues hold and who waits for them. The rules for who may start are in the hosts domain.
 * `unlimited` are the capabilities the worker has without a queue. There is always room for them, except
 * that asking one agent, such as "agent:claude", takes a slot of the queue for all agents. `missing` are the
 * queues for one agent that cannot be asked now, so there is no room in them. Both lists may change.
 */
export const makeQueueKeeper = (
  queues: ReadonlyArray<WorkerQueue>,
  {
    unlimited = [],
    missing = [],
    onBackOff = () => undefined,
    clock = Date.now,
    machine = ALONE,
    lookAgainMs = LOOK_AGAIN_MS,
  }: QueueKeeperOptions = {},
) => {
  const resources = buildResources(queues);
  const limitOf = (queue: WorkerQueue): number => resources.get(resourceKey(queue))?.state.limit ?? 0;
  const deciding = Semaphore.makeUnsafe(1);
  const holding = new Map<Asking, number>();
  const ending = Deferred.makeUnsafe<void>();

  /** Mutable scheduler state consolidated in one record. */
  const state: {
    isClaiming: boolean;
    waiting: ReadonlyArray<Asking>;
    passedOver: WaitingTask | undefined;
    isFirst: boolean;
    refused: ReadonlyArray<ReadonlyArray<string>>;
    takesRuns: boolean;
    load: HostLoad | undefined;
    others: ReturnType<MachineShare["others"]>;
  } = {
    isClaiming: false,
    waiting: [],
    passedOver: undefined,
    isFirst: false,
    refused: [],
    takesRuns: true,
    load: undefined,
    others: machine.others(),
  };

  const ownTasks = () => [...holding].map(([{ queues: taskQueues }, sinceMs]) => ({ queues: taskQueues, sinceMs }));
  const ownQueues = () => ownTasks().flatMap((task) => task.queues);
  const othersQueues = () => state.others.running.flatMap((task) => task.queues);
  const now = () => ({ running: [...ownQueues(), ...othersQueues()], limitOf, load: state.load, atMs: clock() });
  const ownLine = (): ReadonlyArray<WaitingTask> =>
    state.passedOver && state.takesRuns ? [...state.waiting, state.passedOver] : state.waiting;
  const inLine = (): ReadonlyArray<WaitingTask> =>
    [...ownLine(), ...state.others.waiting].sort((a, b) => a.sinceMs - b.sinceMs);

  const startThoseThatMay = (): void => {
    state.others = machine.others();
    const started: Array<Asking> = [];
    let turn: "not asked" | "ours" | "refused" = "not asked";
    while (!state.isClaiming) {
      const line = turn === "refused" ? inLine().map((task) => (isShared(task) ? { ...task, isAway: true } : task)) : inLine();
      const next = nextToStart(line, now());
      const step = state.waiting.find((each) => each === next);
      if (step === undefined) break;
      if (turn === "not asked" && isShared(step)) {
        const heard = machine.takeTurn();
        turn = heard ? "ours" : "refused";
        state.others = heard ?? state.others;
        continue;
      }
      state.waiting = state.waiting.filter((each) => each !== step);
      holding.set(step, clock());
      started.push(step);
    }
    machine.tell({
      running: ownTasks(),
      waiting: ownLine().filter((task) => hasOwnRoom(task.queues, now())),
    });
    for (const step of started) Deferred.doneUnsafe(step.started, Effect.void);
  };

  const leave = (step: Asking): void => {
    state.waiting = state.waiting.filter((each) => each !== step);
    holding.delete(step);
    startThoseThatMay();
  };

  const slotsFor = (queue: WorkerQueue): number => Math.max(0, slotsLeft(queue, othersQueues()));
  const ownLimitOf = (key: string): number => {
    const { queues: sharers = [], state: { limit } = { limit: 0 } } = resources.get(key) ?? {};
    const taken = key === "gpu" ? othersQueues().filter(isOnGpu).length : 0;
    return Math.max(0, Math.min(sharers.reduce((sum, queue) => sum + slotsFor(queue), 0), limit - taken));
  };

  const queuesOf = (needs: ReadonlyArray<string>): ReadonlyArray<WorkerQueue> =>
    [...new Set(needs.flatMap((need) => queueFor(queues, need) ?? []))];

  const has = (capability: string): boolean =>
    unlimited.includes(capability) || queues.some(({ name }) => name === capability && !missing.includes(name));

  const offer = (): readonly [available: ReadonlyArray<string>, noRoomFor: ReadonlyArray<ReadonlyArray<string>>] => {
    const line = inLine();
    const view = { ...now(), ahead: line };
    const { passedOver } = state;
    const itsTurn =
      passedOver && mayStart(passedOver.queues, { ...view, ahead: line.slice(0, line.indexOf(passedOver)) })
        ? passedOver.queues
        : [];
    state.refused = state.refused.filter((needs) => {
      const wanted = queuesOf(needs);
      return !wanted.every((queue) => itsTurn.includes(queue)) && !mayStart(wanted, view);
    });
    const isFree = (queue: WorkerQueue) =>
      !(state.others.isDeciding && queue.resource !== "provider") && (itsTurn.includes(queue) || mayStart([queue], view));
    const available = [
      ...queues.filter((queue) => has(queue.name) && isFree(queue)).map(({ name }) => name),
      ...unlimited.filter((capability) => {
        const queue = queueFor(queues, capability);
        return queue === undefined || isFree(queue);
      }),
    ];
    return [available, state.refused];
  };

  const takeRoom = (
    needs: ReadonlyArray<string>,
    wait: boolean,
    run?: object,
    onEnd: (step: Asking) => void = leave,
  ): Effect.Effect<"taken" | "elsewhere", never, Scope.Scope> => {
    if (!needs.every(has)) return Effect.succeed("elsewhere");
    const wanted = queuesOf(needs);
    if (wanted.length === 0) return Effect.succeed("taken");
    return Effect.gen(function* () {
      const started = Deferred.makeUnsafe<void>();
      const step = yield* deciding.withPermits(1)(
        Effect.acquireRelease(
          Effect.sync((): Asking => {
            const turn = !wait && state.passedOver && sameQueues(state.passedOver.queues, wanted) ? state.passedOver : undefined;
            const before = turn ?? (!wait && state.isFirst ? state.passedOver : undefined);
            if (!wait) state.isFirst = false;
            const asking = { queues: wanted, sinceMs: before?.sinceMs ?? clock(), started, run };
            state.waiting = [...state.waiting, asking].sort((a, b) => a.sinceMs - b.sinceMs);
            if (turn) state.passedOver = undefined;
            startThoseThatMay();
            if (!wait && !holding.has(asking)) {
              state.passedOver ??= turn;
              if (wanted.length > 1) state.refused = [...state.refused.filter((each) => each.join() !== needs.join()), needs];
              leave(asking);
            }
            return asking;
          }),
          (asking) => Effect.sync(() => onEnd(asking)),
        ),
      );
      if (holding.has(step)) return "taken";
      if (!wait) return "elsewhere";
      const lookAgain = Effect.sync(() => {
        if (state.waiting[0] === step) startThoseThatMay();
      });
      return yield* Deferred.await(started).pipe(
        Effect.raceFirst(Effect.forever(Effect.delay(lookAgain, lookAgainMs))),
        Effect.onInterrupt(() => Effect.sync(() => leave(step))),
        Effect.as("taken" as const),
      );
    });
  };

  const hear = ({ job, passedOver: needs = [] }: ClaimAnswer): void => {
    const wanted = queuesOf(needs);
    state.isFirst = job !== null && needs.length === 0;
    if (wanted.length > 0) {
      const before = state.passedOver && sameQueues(state.passedOver.queues, wanted) ? state.passedOver : undefined;
      state.passedOver = before ?? { queues: wanted, sinceMs: clock(), isAway: true };
    } else if (job === null) {
      state.passedOver = undefined;
    }
  };

  const look = (reading: HostLoad): void => {
    const atMs = clock();
    state.load = { ...reading, gpuMemoryTotalGb: reading.gpuMemoryTotalGb ?? state.load?.gpuMemoryTotalGb };
    state.others = machine.others();
    const running = ownQueues();
    const onGpu = {
      othersRunning: othersQueues().filter(isOnGpu).length,
      lastStartMs: Math.max(...[...ownTasks(), ...state.others.running].flatMap(({ queues: taskQueues, sinceMs }) => (taskQueues.some(isOnGpu) ? [sinceMs] : []))),
    };
    for (const [key, resource] of resources) {
      const { state: prevState, rateLimited } = resource;
      const taken = running.filter((queue) => resourceKey(queue) === key).length;
      resource.state = nextResourceState(resource.queues, prevState, { running: taken, ...onGpu, load: state.load, rateLimited, atMs });
      resource.rateLimited = false;
      if (resource.state.holdUntilMs !== prevState.holdUntilMs && resource.state.limit < prevState.limit) {
        onBackOff(key, prevState.limit, resource.state.limit);
      }
    }
    startThoseThatMay();
  };

  const report = (): ReadonlyArray<WorkerQueueLoad> => {
    const running = ownQueues();
    return queues.map((queue) => {
      const key = resourceKey(queue);
      const own = running.filter((each) => each === queue).length;
      const beside = running.filter((each) => resourceKey(each) === key).length - own;
      return {
        name: queue.name,
        resource: queue.resource,
        limit: Math.min(slotsFor(queue), Math.max(0, ownLimitOf(key) - beside)),
        slots: queue.slots,
        running: own,
        waiting: state.waiting.filter((step) => step.queues.includes(queue)).length,
      };
    });
  };

  return {
    has,
    resourcesFor: (needs: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(queuesOf(needs).map(({ resource }) => resource))],
    takesGpu: (needs: ReadonlyArray<string>): boolean => queuesOf(needs).some(isOnGpu),
    available: () => offer()[0],
    room: (needs: ReadonlyArray<string>, wait: boolean) => takeRoom(needs, wait),
    forRun: () =>
      makeRunRoomHolder({
        has,
        queuesOf,
        holding,
        waiting: () => state.waiting,
        ending,
        clock,
        refreshOthers: () => { state.others = machine.others(); },
        inLine,
        currentView: now,
        startThoseThatMay,
        leave,
        takeRoom,
      }),
    claimWithRoom: <A extends ClaimAnswer, E, R>(claim: (...room: ReturnType<typeof offer>) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      deciding.withPermits(1)(
        Effect.suspend(() => {
          state.takesRuns = true;
          startThoseThatMay();
          state.isClaiming = true;
          return claim(...offer());
        }).pipe(
          Effect.tap((answer) => Effect.sync(() => hear(answer))),
          Effect.ensuring(
            Effect.sync(() => {
              state.isClaiming = false;
              startThoseThatMay();
            }),
          ),
        ),
      ),
    takeNoRuns: () => {
      if (!state.takesRuns) return;
      state.takesRuns = false;
      startThoseThatMay();
    },
    beginNoStep: () => Deferred.doneUnsafe(ending, Effect.void),
    rateLimited: (capabilities: ReadonlyArray<string>) => {
      for (const queue of queuesOf(capabilities)) {
        const resource = resources.get(resourceKey(queue));
        if (resource) resource.rateLimited = true;
      }
    },
    look,
    report,
    limit: () => [...resources.keys()].reduce((sum, key) => sum + ownLimitOf(key), 0),
  };
};

export type QueueKeeper = ReturnType<typeof makeQueueKeeper>;
