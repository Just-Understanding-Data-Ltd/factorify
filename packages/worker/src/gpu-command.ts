/** A command of somebody's own, which runs when it is its turn on this machine's GPU. */
import { spawn } from "node:child_process";
import { startGuard } from "@factorify/provider-core/guard";
import { exitCodeOf, signalGroup } from "@factorify/provider-core/node";
import { Clock, Data, Deferred, Effect, Exit, Queue } from "effect";
import { takeGpu } from "./gpu-turn";
import { isAlive, programEnvironment } from "./machine-share";

const LOOK_EVERY = "20 millis";
/** For the system to clear away what was killed. */
const CLEARED_AFTER_MS = 1_000;

/** Why a command could not be started, with the exit code that a shell has for it. */
class NotStarted extends Data.TaggedError("NotStarted")<{ readonly message: string; readonly exitCode: 126 | 127 }> {}
const notStarted = (program: string, why: string) =>
  why.endsWith("ENOENT")
    ? new NotStarted({ message: `There is no program ${program}`, exitCode: 127 })
    : new NotStarted({ message: `Could not run ${program}: ${why}`, exitCode: 126 });

interface GpuCommand {
  readonly program: string;
  readonly args: ReadonlyArray<string>;
  /** The worker queue whose slot it takes, and what it takes of the GPU's memory. */
  readonly queue: string | undefined;
  readonly memoryGb: number | undefined;
  /** What this process is told. The command is told it too, with all that it started. */
  readonly signals: Queue.Dequeue<NodeJS.Signals>;
  /** How long they may take to end, from the first signal or else from the command's own end. Then they are killed. */
  readonly graceMs: number;
  readonly say: (line: string) => void;
}

/** Runs it on this process's terminal, in a process group of its own. It has ended when nothing of the group is left. */
const runGroup = Effect.fnUntraced(function* ({ program, args, signals, graceMs }: GpuCommand) {
  const exit = yield* Deferred.make<number, NotStarted>();
  const child = yield* Effect.try({
    try: () => spawn(program, [...args], { stdio: "inherit", detached: true, env: programEnvironment(true) }),
    catch: (error) => notStarted(program, error instanceof Error ? error.message : String(error)),
  });
  child.on("error", ({ message }) => {
    // One that runs may not be ours to signal, such as with sudo. It is waited for then.
    if (child.pid === undefined) Deferred.doneUnsafe(exit, Exit.fail(notStarted(program, message)));
  });
  // Once only: a program may save its work when it is told to end, and drop it when it is told again.
  let isTold = false;
  child.once("exit", (code, signal) => {
    if (!isTold) signalGroup(child, "SIGTERM");
    Deferred.doneUnsafe(exit, Exit.succeed(exitCodeOf(code, signal)));
  });
  // Killed outright, this process can end nothing any more, and nobody counts the command.
  const guard = startGuard(child, graceMs);
  // The command works as well without it.
  guard.on("error", () => undefined);
  yield* Effect.addFinalizer(() => Effect.sync(() => guard.kill("SIGKILL")));
  const passOn = Effect.map(Queue.take(signals), (signal) => {
    isTold ||= signal === "SIGTERM";
    signalGroup(child, signal);
  });

  yield* Effect.raceFirst(passOn, Deferred.await(exit));
  const killAtMs = (yield* Clock.currentTimeMillis) + graceMs;
  yield* Effect.forkScoped(Effect.forever(passOn));
  while (child.pid !== undefined && isAlive(-child.pid)) {
    const lateMs = (yield* Clock.currentTimeMillis) - killAtMs;
    if (lateMs >= CLEARED_AFTER_MS) break;
    if (lateMs >= 0) signalGroup(child, "SIGKILL");
    yield* Effect.sleep(LOOK_EVERY);
  }
  return yield* Deferred.await(exit);
});

/** Runs a command in its turn, and answers its exit code. Inside a step or a command that has the GPU, it starts at once. */
export const runOnGpu = Effect.fnUntraced(function* (command: GpuCommand) {
  const { queue, memoryGb, signals, say } = command;
  const turn = process.env["FACTORIFY_HOLDS_GPU"]
    ? Effect.void
    : takeGpu({ queue, memoryGb, onWait: () => say("waiting for this machine's GPU"), onTrouble: say });
  const stopped = yield* Effect.raceFirst(Effect.as(turn, undefined), Queue.take(signals));
  return stopped === undefined ? yield* runGroup(command) : exitCodeOf(null, stopped);
}, Effect.scoped);
