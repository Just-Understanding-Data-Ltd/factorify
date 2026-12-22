/** The GPU for work outside a run. It takes its turn as a step does, so every worker of this machine counts it. */
import { workerQueue } from "@factorify/application/control-plane/worker";
import { Effect, type Scope } from "effect";
import { openMachineShare } from "./machine-share";
import { makeQueueKeeper } from "./queue-keeper";
import { makeHostLoadReader } from "./telemetry";

const LOOK_EVERY = "15 seconds";

/** Waits for a slot of a GPU queue as a step does that needs one, and keeps it until the scope closes. */
export const takeGpu = ({ queue = "gpu:heavy", memoryGb, onWait, onTrouble }: {
  /** The queue as this machine's workers name it. When absent, the one for heavy work that they have by default. */
  readonly queue?: string | undefined;
  /** What the work takes of the GPU's memory. */
  readonly memoryGb?: number | undefined;
  /** Told when it cannot be had at once. */
  readonly onWait: () => void;
  /** Told when nobody can say what else is on it, so that the work does not wait. */
  readonly onTrouble: (message: string) => void;
}): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const gpu = workerQueue(queue, { slots: 1, resource: "gpu", memoryGb });
    const queues = makeQueueKeeper([gpu], { machine: openMachineShare({ onTrouble }) });
    const readHostLoad = makeHostLoadReader();
    const look = Effect.sync(() => queues.look(readHostLoad()));
    yield* look;
    if ((yield* queues.room([gpu.name], false)) === "taken") return;
    onWait();
    yield* Effect.raceFirst(queues.room([gpu.name], true), Effect.forever(Effect.delay(look, LOOK_EVERY)));
  });
