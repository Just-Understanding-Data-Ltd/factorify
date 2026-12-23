/** `factorify with-gpu`: a command of your own takes its turn on this machine's GPU, among the steps of all its workers. */
import { readWorkerQueues, runOnGpu } from "@factorify/worker";
import { Effect, Queue, type Scope } from "effect";
import { type CommandResult, isHelp, printed } from "./commands/command";
import { readCommandLine } from "./flags";

/** How long what the command started may take to end once it is told to. */
const GRACE_MS = 10_000;
/** The same inside a step or another with-gpu, which kill this one after five and ten seconds: the command has gone by then. */
const INNER_GRACE_MS = 4_000;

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
  "after ten seconds. Inside a step that has the GPU, or inside another with-gpu, the command starts at once, and",
  "what is left is killed after four.",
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
  // Ctrl-Z does not reach the command. Stopped alone, this process would no longer count for it.
  const goOn = () => undefined;
  yield* Effect.acquireRelease(
    Effect.sync(() => process.on("SIGTSTP", goOn)),
    () => Effect.sync(() => process.off("SIGTSTP", goOn)),
  );
  return signals;
});

interface WithGpuContext {
  /** Prints a line of its own; what the command prints goes where it would without this. */
  readonly tell: (line: string) => void;
  readonly signals: Effect.Effect<Queue.Dequeue<NodeJS.Signals>, never, Scope.Scope>;
  readonly graceMs: number;
}

/** Run `factorify with-gpu ...`, and answer once the command has ended. */
export const runWithGpu = async (
  args: ReadonlyArray<string>,
  { tell = (line) => void process.stderr.write(`${line}\n`), signals = ownSignals, graceMs = process.env["FACTORIFY_HOLDS_GPU"] ? INNER_GRACE_MS : GRACE_MS }: Partial<WithGpuContext> = {},
): Promise<CommandResult> => {
  const mistake = (message: string): CommandResult => ({ exitCode: 2, stdout: "", stderr: `${message}\n${usage}\n` });
  const end = args.indexOf("--");
  const options = end === -1 ? args : args.slice(0, end);
  if (args.length === 0 || options.some(isHelp)) return printed(usage);
  const [program, ...rest] = end === -1 ? [] : args.slice(end + 1);
  if (program === undefined) return mistake("Write the command to run after --");
  const read = readCommandLine(options, { words: [0, 0], values: ["queue", "memory"], switches: [] });
  if (!read.ok) return mistake(read.message);
  const { queue, memory } = Object.fromEntries(read.line.values);
  const memoryGb = memory === undefined ? undefined : Number(/^(\d+(?:\.\d+)?)gb$/i.exec(memory)?.[1] ?? 0);
  if (memoryGb === 0) return mistake(`--memory takes a size like 20gb, not ${memory}`);
  const named = queue === undefined ? undefined : readWorkerQueues({ [queue]: 1 });
  if (named?.ok === false) return mistake(`--queue: ${named.message}`);

  const say = (line: string) => tell(`factorify with-gpu: ${line}`);
  return Effect.runPromise(
    signals.pipe(
      Effect.flatMap((heard) => runOnGpu({ program, args: rest, queue, memoryGb, signals: heard, graceMs, say })),
      Effect.scoped,
      Effect.match({
        onSuccess: (exitCode): CommandResult => ({ exitCode, stdout: "", stderr: "" }),
        onFailure: ({ exitCode, message }): CommandResult => ({ exitCode, stdout: "", stderr: `${message}\n` }),
      }),
    ),
  );
};
