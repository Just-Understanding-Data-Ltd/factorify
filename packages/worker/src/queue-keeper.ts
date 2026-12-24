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

const sameQueues = (one: ReadonlyArray<WorkerQueue>, other: ReadonlyArray<WorkerQueue>): boolean =>
  one.length === other.length && one.every((queue) => other.includes(queue));

/** Whether it takes of what the workers of a machine share. */
const isShared = ({ queues }: WaitingTask): boolean => queues.some(({ resource }) => resource !== "provider");
const isOnGpu = ({ resource }: WorkerQueue): boolean => resource === "gpu";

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
  }: {
    readonly unlimited?: ReadonlyArray<string>;
    readonly missing?: ReadonlyArray<string>;
    /** Told when a resource was full and its queues may run fewer tasks for a while. */
    readonly onBackOff?: (resource: string, from: number, to: number) => void;
    readonly clock?: () => number;
    /** The other workers of this machine, which use the same GPU and memory; none when absent. */
    readonly machine?: MachineShare;
    readonly lookAgainMs?: number;
  } = {},
) => {
  interface Resource {
    readonly queues: ReadonlyArray<WorkerQueue>;
    state: ResourceState;
    rateLimited: boolean;
  }
  const resources = new Map<string, Resource>();
  for (const queue of queues) {
    const key = resourceKey(queue);
    if (resources.has(key)) continue;
    const sharers = queues.filter((each) => resourceKey(each) === key);
    resources.set(key, { queues: sharers, state: initialResourceState(sharers), rateLimited: false });
  }
  const limitOf = (queue: WorkerQueue): number => resources.get(resourceKey(queue))?.state.limit ?? 0;

  const deciding = Semaphore.makeUnsafe(1);
  /** While the control plane is asked for a run nothing starts, so that what it was told is free stays free. */
  let isClaiming = false;
  /** The steps that hold their queues, and since when. */
  const holding = new Map<Asking, number>();
  /** Those that asked first come first. */
  let waiting: ReadonlyArray<Asking> = [];
  /** The first run in line on the control plane, while this worker has no room for it. */
  let passedOver: WaitingTask | undefined;
  /** Whether the run that was handed over last is that one, or comes before it: the control plane passed over none. */
  let isFirst = false;
  /** What steps needed that found no room, though each of their queues may have some. */
  let refused: ReadonlyArray<ReadonlyArray<string>> = [];
  /** Whether that run could come here now: a worker with as many runs as it may have asks for none. */
  let takesRuns = true;
  let load: HostLoad | undefined;
  /** The tasks of the machine's other workers, as last read. */
  let others = machine.others();
  /** Settled when the worker is stopped: from then on no run begins a step here. */
  const ending = Deferred.makeUnsafe<void>();

  const ownTasks = () => [...holding].map(([{ queues }, sinceMs]) => ({ queues, sinceMs }));
  const ownQueues = () => ownTasks().flatMap((task) => task.queues);
  const othersQueues = () => others.running.flatMap((task) => task.queues);
  const now = () => ({ running: [...ownQueues(), ...othersQueues()], limitOf, load, atMs: clock() });
  const ownLine = (): ReadonlyArray<WaitingTask> => (passedOver && takesRuns ? [...waiting, passedOver] : waiting);
  const inLine = (): ReadonlyArray<WaitingTask> => [...ownLine(), ...others.waiting].sort((a, b) => a.sinceMs - b.sinceMs);

  /** Give room to those that may have it, in turn with the machine's other workers, and tell these what is taken now. */
  const startThoseThatMay = () => {
    others = machine.others();
    const started: Array<Asking> = [];
    let turn: "not asked" | "ours" | "refused" = "not asked";
    while (!isClaiming) {
      // Without the turn a step that takes of what is shared keeps its place in line, and only the rest may start.
      const line = turn === "refused" ? inLine().map((task) => (isShared(task) ? { ...task, isAway: true } : task)) : inLine();
      const next = nextToStart(line, now());
      const step = waiting.find((each) => each === next);
      if (step === undefined) break;
      if (turn === "not asked" && isShared(step)) {
        const heard = machine.takeTurn();
        turn = heard ? "ours" : "refused";
        others = heard ?? others;
        continue;
      }
      waiting = waiting.filter((each) => each !== step);
      holding.set(step, clock());
      started.push(step);
    }
    machine.tell({
      running: ownTasks(),
      // Also a run that waits on the control plane: this worker takes it as soon as there is room.
      waiting: ownLine().filter((task) => hasOwnRoom(task.queues, now())),
    });
    // Only now, for by then every other worker can know of them.
    for (const step of started) Deferred.doneUnsafe(step.started, Effect.void);
  };

  const leave = (step: Asking) => {
    waiting = waiting.filter((each) => each !== step);
    holding.delete(step);
    // Also one that only waited may have kept room for itself.
    startThoseThatMay();
  };

  /** How many of its tasks this worker may run at once, by the slots that the other workers leave it. */
  const slotsFor = (queue: WorkerQueue): number => Math.max(0, slotsLeft(queue, othersQueues()));
  /** How many tasks of this worker the resource may have at once: on the GPU, what the other workers leave of it. */
  const ownLimitOf = (key: string): number => {
    const { queues: sharers = [], state: { limit } = { limit: 0 } } = resources.get(key) ?? {};
    const taken = key === "gpu" ? othersQueues().filter(isOnGpu).length : 0;
    return Math.max(0, Math.min(sharers.reduce((sum, queue) => sum + slotsFor(queue), 0), limit - taken));
  };

  /** Two agents of one step share a slot, as two of the same capability do. */
  const queuesOf = (needs: ReadonlyArray<string>): ReadonlyArray<WorkerQueue> => [...new Set(needs.flatMap((need) => queueFor(queues, need) ?? []))];

  const has = (capability: string): boolean => unlimited.includes(capability) || queues.some(({ name }) => name === capability && !missing.includes(name));

  /**
   * The capabilities that a run may be claimed for: the next step of such a run would start here at once,
   * unless it needs all of one of the sets in `noRoomFor`.
   */
  const offer = (): readonly [available: ReadonlyArray<string>, noRoomFor: ReadonlyArray<ReadonlyArray<string>>] => {
    const line = inLine();
    const view = { ...now(), ahead: line };
    // The run that was passed over is offered all it needs: the room kept for it must not keep it out.
    const itsTurn = passedOver && mayStart(passedOver.queues, { ...view, ahead: line.slice(0, line.indexOf(passedOver)) }) ? passedOver.queues : [];
    refused = refused.filter((needs) => {
      const wanted = queuesOf(needs);
      return !wanted.every((queue) => itsTurn.includes(queue)) && !mayStart(wanted, view);
    });
    const isFree = (queue: WorkerQueue) =>
      // Nobody can say what is left while another worker takes some of it.
      !(others.isDeciding && queue.resource !== "provider") && (itsTurn.includes(queue) || mayStart([queue], view));
    const available = [
      ...queues.filter((queue) => has(queue.name) && isFree(queue)).map(({ name }) => name),
      ...unlimited.filter((capability) => {
        const queue = queueFor(queues, capability);
        return queue === undefined || isFree(queue);
      }),
    ];
    return [available, refused];
  };

  /** `room` below, for a step of this `run`; `onEnd` is what becomes of its room when it ends. */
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
            // A run that was passed over comes with its next step alone, and has its turn by when it was first told of.
            // So has one that is handed over before it: the room kept for a run behind it must not keep it out.
            const turn = !wait && passedOver && sameQueues(passedOver.queues, wanted) ? passedOver : undefined;
            const before = turn ?? (!wait && isFirst ? passedOver : undefined);
            if (!wait) isFirst = false;
            const asking = { queues: wanted, sinceMs: before?.sinceMs ?? clock(), started, run };
            waiting = [...waiting, asking].sort((a, b) => a.sinceMs - b.sinceMs);
            if (turn) passedOver = undefined;
            startThoseThatMay();
            if (!wait && !holding.has(asking)) {
              passedOver ??= turn;
              // For one queue alone, what is available says it.
              if (wanted.length > 1) refused = [...refused.filter((each) => each.join() !== needs.join()), needs];
              leave(asking);
            }
            return asking;
          }),
          (asking) => Effect.sync(() => onEnd(asking)),
        ),
      );
      if (holding.has(step)) return "taken";
      if (!wait) return "elsewhere";
      // Another worker that makes room says so in its file alone, so the first in line looks there for them all.
      const lookAgain = Effect.sync(() => {
        if (waiting[0] === step) startThoseThatMay();
      });
      return yield* Deferred.await(started).pipe(
        Effect.raceFirst(Effect.forever(Effect.delay(lookAgain, lookAgainMs))),
        Effect.onInterrupt(() => Effect.sync(() => leave(step))),
        Effect.as("taken" as const),
      );
    });
  };

  const hear = ({ job, passedOver: needs = [] }: ClaimAnswer) => {
    const wanted = queuesOf(needs);
    isFirst = job !== null && needs.length === 0;
    if (wanted.length > 0) {
      const before = passedOver && sameQueues(passedOver.queues, wanted) ? passedOver : undefined;
      passedOver = before ?? { queues: wanted, sinceMs: clock(), isAway: true };
    } else if (job === null) {
      passedOver = undefined;
    }
  };

  return {
    has,
    /** What a step that has room for these uses up here. A capability without a queue uses up nothing. */
    resourcesFor: (needs: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(queuesOf(needs).map(({ resource }) => resource))],
    /** Whether a step that has room for these is on the GPU. */
    takesGpu: (needs: ReadonlyArray<string>): boolean => queuesOf(needs).some(isOnGpu),
    available: () => offer()[0],
    /**
     * Room for a step for as long as the scope is open, in all of its queues at once or in none, so that two
     * steps cannot each hold what the other waits for; "elsewhere" when this worker cannot give it, or not now.
     */
    room: (needs: ReadonlyArray<string>, wait: boolean) => takeRoom(needs, wait),
    /**
     * Room for the steps of one run. When one ends and the next needs the same queues, that one goes on with its room,
     * whoever else waits, so that a run is finished before others are begun. Whatever else a step had is free at once.
     */
    forRun: () => {
      const run = {};
      const kept = new Set<Kept>();
      const letGo = (all: ReadonlyArray<Kept>) => {
        for (const each of all) {
          clearTimeout(each.timer);
          kept.delete(each);
        }
        for (const { step } of all) leave(step);
      };
      const keep = (step: Asking, sinceMs: number) => {
        // Another step of the run waits for the same already, in line with everyone.
        if (waiting.some((each) => each.run === run && sameQueues(each.queues, step.queues))) return leave(step);
        const mine: Kept = { step, sinceMs, timer: setTimeout(() => letGo([mine]), KEEP_MS) };
        kept.add(mine);
      };
      const onEnd = (step: Asking) => {
        const sinceMs = holding.get(step);
        return sinceMs === undefined ? leave(step) : keep(step, sinceMs);
      };
      /** What the run goes on with, now that a step needs these. */
      const goOn = (needs: ReadonlyArray<string>): Kept | undefined => {
        const wanted = needs.every(has) ? queuesOf(needs) : [];
        const mine = [...kept].find(({ step }) => sameQueues(step.queues, wanted));
        letGo([...kept].filter((each) => each !== mine));
        if (mine === undefined) return undefined;
        clearTimeout(mine.timer);
        kept.delete(mine);
        holding.delete(mine.step);
        others = machine.others();
        const ahead = clock() - mine.sinceMs < GO_ON_MS ? [] : inLine();
        // The last reading still shows what the step before did, so only slots and limits say whether there is room for another.
        const isMine = mayStart(wanted, { ...now(), load: undefined, ahead });
        if (isMine) holding.set(mine.step, clock());
        startThoseThatMay();
        return isMine ? mine : undefined;
      };
      return {
        room: (needs: ReadonlyArray<string>, wait: boolean): Effect.Effect<"taken" | "elsewhere", never, Scope.Scope> =>
          Effect.suspend(() =>
            Deferred.isDoneUnsafe(ending)
              ? Effect.succeed("elsewhere" as const)
              : Effect.acquireRelease(
                  Effect.sync(() => goOn(needs)),
                  (mine) => Effect.sync(() => mine && keep(mine.step, mine.sinceMs)),
                ).pipe(
                  Effect.flatMap((mine) => (mine ? Effect.succeed("taken" as const) : takeRoom(needs, wait, run, onEnd))),
                  Effect.raceFirst(Effect.as(Deferred.await(ending), "elsewhere" as const)),
                ),
          ),
        /** The run asks for no more. */
        end: () => letGo([...kept]),
      };
    },
    /** Ask for a run with the room there is, and tell which steps would find none. */
    claimWithRoom: <A extends ClaimAnswer, E, R>(claim: (...room: ReturnType<typeof offer>) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      deciding.withPermits(1)(
        Effect.suspend(() => {
          takesRuns = true;
          // Room that another worker has made since goes to the steps that wait here, before a new run is asked for.
          startThoseThatMay();
          isClaiming = true;
          return claim(...offer());
        }).pipe(
          Effect.tap((answer) => Effect.sync(() => hear(answer))),
          Effect.ensuring(
            Effect.sync(() => {
              isClaiming = false;
              startThoseThatMay();
            }),
          ),
        ),
      ),
    /** The worker asks for no more runs for now, so nothing is kept for one. */
    takeNoRuns: () => {
      if (!takesRuns) return;
      takesRuns = false;
      startThoseThatMay();
    },
    /** The worker stops. What a run began now would be cut off with it, so each goes on elsewhere from its next step. */
    beginNoStep: () => Deferred.doneUnsafe(ending, Effect.void),
    /** A provider refused work that ran in these queues. */
    rateLimited: (capabilities: ReadonlyArray<string>) => {
      for (const queue of queuesOf(capabilities)) {
        const resource = resources.get(resourceKey(queue));
        if (resource) resource.rateLimited = true;
      }
    },
    /** Set every resource's limit by what the host is doing now. */
    look: (reading: HostLoad) => {
      const atMs = clock();
      // One failed reading must not make the GPU look like one that shares the host's memory.
      load = { ...reading, gpuMemoryTotalGb: reading.gpuMemoryTotalGb ?? load?.gpuMemoryTotalGb };
      others = machine.others();
      const running = ownQueues();
      const onGpu = {
        othersRunning: othersQueues().filter(isOnGpu).length,
        lastStartMs: Math.max(...[...ownTasks(), ...others.running].flatMap(({ queues, sinceMs }) => (queues.some(isOnGpu) ? [sinceMs] : []))),
      };
      for (const [key, resource] of resources) {
        const { state, rateLimited } = resource;
        const taken = running.filter((queue) => resourceKey(queue) === key).length;
        resource.state = nextResourceState(resource.queues, state, { running: taken, ...onGpu, load, rateLimited, atMs });
        resource.rateLimited = false;
        if (resource.state.holdUntilMs !== state.holdUntilMs && resource.state.limit < state.limit) onBackOff(key, state.limit, resource.state.limit);
      }
      startThoseThatMay();
    },
    /** Each queue as it is now. `limit` is how many of its tasks may run beside what else runs on the resource. */
    report: (): ReadonlyArray<WorkerQueueLoad> => {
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
          waiting: waiting.filter((step) => step.queues.includes(queue)).length,
        };
      });
    },
    /** How many tasks this worker may run at once in all. */
    limit: () => [...resources.keys()].reduce((sum, key) => sum + ownLimitOf(key), 0),
  };
};

export type QueueKeeper = ReturnType<typeof makeQueueKeeper>;
