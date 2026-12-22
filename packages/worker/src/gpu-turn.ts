/** The GPU for work outside a run. It takes its turn as a step does, so every worker of this machine counts it. */
import { workerQueue } from "@factorify/application/control-plane/worker";
import { Effect, type Scope } from "effect";
import { openMachineShare } from "./machine-share";
import { makeQueueKeeper } from "./queue-keeper";
import { makeHostLoadReader } from "./telemetry";

const LOOK_EVERY = "15 seconds";

/** Waits for this machine's GPU, and keeps it until the scope closes. */
export const takeGpu = ({ memoryGb, onWait, onTrouble }: {
  /** What the work takes of its memory. */
  readonly memoryGb?: number | undefined;
  /** Told when it cannot be had at once. */
  readonly onWait: () => void;
  /** Told when nobody can say what else is on it, so that the work does not wait. */
  readonly onTrouble: (message: string) => void;
}): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const gpu = workerQueue("gpu", { slots: 1, memoryGb });
    const queues = makeQueueKeeper([gpu], { machine: openMachineShare({ onTrouble }) });
    const readHostLoad = makeHostLoadReader();
    const look = Effect.sync(() => queues.look(readHostLoad()));
    yield* look;
    if ((yield* queues.room([gpu.name], false)) === "taken") return;
    onWait();
    yield* Effect.raceFirst(queues.room([gpu.name], true), Effect.forever(Effect.delay(look, LOOK_EVERY)));
  });
