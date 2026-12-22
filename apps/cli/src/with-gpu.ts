/** `factorify with-gpu`: a command of your own takes its turn on this machine's GPU, among the steps of all its workers. */
import { constants } from "node:os";
import { NodeChildProcessSpawner, NodeFileSystem, NodePath } from "@effect/platform-node";
import { programEnvironment, readWorkerQueues, takeGpu } from "@factorify/worker";
import { Effect, Layer, Queue, type Scope } from "effect";
import { ChildProcess } from "effect/process";
import type { CommandResult } from "./commands/command";
import { readFlags } from "./flags";

/** How long what the command started may take to end once it is told to. */
const GRACE_MS = 10_000;

const usage = [
  "Usage: factorify with-gpu [--queue <name>] [--memory <size>] -- <command> [args...]",
  "",
  "Runs a command when it is its turn on this machine's GPU. Until it ends, the steps of every worker on this",
  "machine count it as one of theirs: they wait for it, or start beside it when there is room.",
  "",
  "  --queue <name>   The worker queue whose slot it takes, so that it never runs beside more of that queue's",
  "                   steps than a worker would allow. Default: gpu:heavy",
  "  --memory <size>  What it takes of the GPU's memory, like 20gb",
  "",
  "It ends with the command's exit code. Stopping it stops everything the command started, and kills what is left",
  "after ten seconds. Inside a step that has the GPU, or inside another with-gpu, the command starts at once.",
].join("\n");

const STOP_SIGNALS = ["SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM"] as const;
/** The same signal this soon is the same Ctrl-C: the terminal sends it, and a wrapper such as tsx passes it on as well. */
const SAME_SIGNAL_MS = 100;

/** The signals that ask this process to stop, for as long as the scope is open. */
const ownSignals = Effect.gen(function* () {
  const signals = yield* Queue.unbounded<NodeJS.Signals>();
  const heardAtMs = new Map<NodeJS.Signals, number>();
  const hear = (signal: NodeJS.Signals) => {
    const atMs = performance.now();
    if (atMs - (heardAtMs.get(signal) ?? -SAME_SIGNAL_MS) >= SAME_SIGNAL_MS) Queue.offerUnsafe(signals, signal);
    heardAtMs.set(signal, atMs);
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => STOP_SIGNALS.forEach((signal) => process.on(signal, hear))),
    () => Effect.sync(() => STOP_SIGNALS.forEach((signal) => process.off(signal, hear))),
  );
  return signals;
});

interface WithGpuContext {
  /** Prints a line of its own; what the command prints goes where it would without this. */
  readonly tell: (line: string) => void;
  readonly signals: Effect.Effect<Queue.Dequeue<NodeJS.Signals>, never, Scope.Scope>;
  readonly graceMs: number;
}

const SIGNAL_NUMBERS: Readonly<Record<string, number | undefined>> = constants.signals;
/** The exit code of what a signal ended, as a shell says it. */
const signalled = (signal: string): number => 128 + (SIGNAL_NUMBERS[signal] ?? 0);

/** What it takes of the GPU. */
interface Taken {
  readonly queue: string | undefined;
  readonly memoryGb: number | undefined;
}

const runInTurn = Effect.fnUntraced(function* (program: string, args: ReadonlyArray<string>, taken: Taken, context: WithGpuContext) {
  const { graceMs } = context;
  const signals = yield* context.signals;
  const say = (line: string) => context.tell(`factorify with-gpu: ${line}`);
  const turn = process.env["FACTORIFY_HOLDS_GPU"]
    ? Effect.void
    : takeGpu({ ...taken, onWait: () => say("waiting for this machine's GPU"), onTrouble: say });
  const stopped = yield* Effect.raceFirst(Effect.as(turn, undefined), Queue.take(signals));
  if (stopped !== undefined) return signalled(stopped);

  const scope = yield* Effect.scope;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      // In a process group of its own, which ends with this inner scope: whatever is left of it is stopped as well.
      const child = yield* ChildProcess.make(program, args, {
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
        env: programEnvironment(true),
        forceKillAfter: graceMs,
      });
      // The time to end runs from the first signal, also when the program itself ends sooner than what it started.
      yield* Queue.take(signals).pipe(
        Effect.flatMap((killSignal) => Effect.forkIn(Effect.ignore(child.kill({ killSignal, forceKillAfter: graceMs })), scope)),
        Effect.forever,
        Effect.forkIn(scope),
      );
      const status = yield* child.exitStatus;
      return status._tag === "Exited" ? status.code : signalled(status.signal);
    }),
  );
}, Effect.scoped);

/** Run `factorify with-gpu ...`, and answer once the command has ended. */
export const runWithGpu = async (
  args: ReadonlyArray<string>,
  { tell = (line) => void process.stderr.write(`${line}\n`), signals = ownSignals, graceMs = GRACE_MS }: Partial<WithGpuContext> = {},
): Promise<CommandResult> => {
  const mistake = (message: string): CommandResult => ({ exitCode: 2, stdout: "", stderr: `${message}\n${usage}\n` });
  const end = args.indexOf("--");
  const options = end === -1 ? args : args.slice(0, end);
  if (args.length === 0 || options.some((arg) => arg === "--help" || arg === "-h")) return { exitCode: 0, stdout: `${usage}\n`, stderr: "" };
  const [program, ...rest] = end === -1 ? [] : args.slice(end + 1);
  if (program === undefined) return mistake("Write the command to run after --");
  const flags = readFlags(options);
  if (!flags.ok) return mistake(flags.message);
  const { queue, memory, ...others } = Object.fromEntries(flags.values);
  const [unknown] = Object.keys(others);
  if (unknown !== undefined) return mistake(`Unknown option: --${unknown}`);
  const memoryGb = memory === undefined ? undefined : Number(/^(\d+(?:\.\d+)?)gb$/i.exec(memory)?.[1] ?? 0);
  if (memoryGb === 0) return mistake(`--memory takes a size like 20gb, not ${memory}`);
  const named = queue === undefined ? undefined : readWorkerQueues({ [queue]: 1 });
  if (named?.ok === false) return mistake(`--queue: ${named.message}`);

  return Effect.runPromise(
    runInTurn(program, rest, { queue, memoryGb }, { tell, signals, graceMs }).pipe(
      Effect.match({
        onSuccess: (exitCode): CommandResult => ({ exitCode, stdout: "", stderr: "" }),
        onFailure: ({ reason }): CommandResult =>
          reason._tag === "NotFound"
            ? { exitCode: 127, stdout: "", stderr: `There is no program ${program}\n` }
            : { exitCode: 126, stdout: "", stderr: `Could not run ${program}: ${reason.message}\n` },
      }),
      Effect.provide(Layer.provide(NodeChildProcessSpawner.layer, Layer.merge(NodeFileSystem.layer, NodePath.layer))),
    ),
  );
};
