/** One worker's queue for the GPU, as a process of its own that does short tasks and writes down when. machine-share.e2e.test.ts starts it. */
import { appendFileSync, existsSync } from "node:fs";
import { workerQueue } from "@factorify/application/control-plane/worker";
import { Effect, Schema } from "effect";
import { openMachineShare } from "./machine-share";
import { makeQueueKeeper } from "./queue-keeper";

const Settings = Schema.Struct({
  name: Schema.String,
  /** The folder that the workers share. */
  folder: Schema.String,
  log: Schema.String,
  /** It begins once this file is there, so that all begin together. */
  go: Schema.String,
  /** How many tasks it does one after the other, while it does as many beside them. */
  tasks: Schema.Number,
  taskMs: Schema.Number,
  /** Whether a task waits for the GPU, or gives up when it is not free. */
  waits: Schema.Boolean,
  renewEveryMs: Schema.optional(Schema.Number),
});
export type GpuWorkerSettings = typeof Settings.Type;

const { name, folder, log, go, tasks, taskMs, waits, renewEveryMs = 10_000 } = Schema.decodeSync(Schema.fromJsonString(Settings))(process.argv[2] ?? "");
const say = (who: string, what: string) => appendFileSync(log, `${who} ${what}\n`);
const queues = makeQueueKeeper([workerQueue("gpu", 1)], { machine: openMachineShare({ folder, renewEveryMs }), lookAgainMs: 10 });

let asked = 0;
const task = Effect.scoped(
  Effect.gen(function* () {
    const id = `${name}${(asked += 1)}`;
    say(id, "asks");
    if ((yield* queues.room(["gpu"], waits)) === "elsewhere") return yield* Effect.sleep(1);
    say(id, "starts");
    yield* Effect.sleep(taskMs);
    say(id, "ends");
  }),
);

say(name, "is up");
while (!existsSync(go)) await new Promise((resolve) => setTimeout(resolve, 5));
// Of two at a time one always waits, and is there to take the GPU as soon as this worker frees it.
await Effect.runPromise(Effect.repeat(task, { times: tasks - 1 }).pipe(Effect.replicateEffect(2, { concurrency: 2 })));
