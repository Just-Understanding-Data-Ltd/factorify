/**
 * This machine, as the commands that install and update Factorify see it. Every program outside, such as
 * git, pnpm, launchctl or ssh, is run through `run`, so a test that puts another machine in its place
 * touches nothing of the real one.
 */
import { constants, homedir, hostname } from "node:os";
import { resolve } from "node:path";
import { type Duration, Effect, type PlatformError, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { type CommandFailure, refuse } from "../commands/command";

/** What a program printed, less the last line's end, and how it ended. */
export interface Ran {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  readonly cwd?: string | undefined;
  /** Over the settings that this process has. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** Told each line as it is printed. */
  readonly onLine?: ((line: string) => void) | undefined;
}

type Running<A, E = never> = Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>;

export interface Machine {
  /** The checkout that this command runs from. */
  readonly checkout: string;
  readonly home: string;
  readonly host: string;
  readonly platform: string;
  readonly uid: number;
  /** How often a command looks for what it waits for. */
  readonly pace: Duration.Input;
  /** How long a service may take to come back after a restart. */
  readonly patience: Duration.Input;
  /** Runs a program to its end. One that is not there ends with 127, as in a shell. */
  readonly run: (program: string, args: ReadonlyArray<string>, options?: RunOptions) => Running<Ran>;
}

const SIGNAL_NUMBERS: Readonly<Record<string, number | undefined>> = constants.signals;
/** The exit code of what a signal ended, as a shell says it. */
export const signalled = (signal: string): number => 128 + (SIGNAL_NUMBERS[signal] ?? 0);

const linesOf = (output: Stream.Stream<Uint8Array, PlatformError.PlatformError>, onLine: RunOptions["onLine"]) =>
  output.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.tap((line) => Effect.sync(() => onLine?.(line))),
    Stream.runCollect,
    Effect.map((lines) => lines.join("\n")),
  );

export const runProgram: Machine["run"] = (program, args, { cwd, env, onLine } = {}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(program, [...args], { stdin: "ignore", extendEnv: true, ...(cwd === undefined ? {} : { cwd }), ...(env === undefined ? {} : { env }) }),
    );
    const [stdout, stderr, status] = yield* Effect.all([linesOf(child.stdout, onLine), linesOf(child.stderr, onLine), child.exitStatus], { concurrency: "unbounded" });
    return { exitCode: status._tag === "Exited" ? Number(status.code) : signalled(status.signal), stdout, stderr };
  }).pipe(
    Effect.scoped,
    Effect.catch(({ reason, message }) =>
      Effect.succeed({ exitCode: 127, stdout: "", stderr: reason._tag === "NotFound" ? `${program}: command not found` : `${program}: ${message}` }),
    ),
  );

export const thisMachine = (): Machine => ({
  checkout: resolve(import.meta.dirname, "../../../.."),
  home: homedir(),
  host: hostname(),
  platform: process.platform,
  uid: process.getuid?.() ?? 0,
  pace: "1 second",
  patience: "3 minutes",
  run: runProgram,
});

/** How much of what a program said goes into a refusal. */
const LAST_LINES = 15;

/** The end of what a program said, for a refusal. */
export const lastWords = ({ exitCode, stdout, stderr }: Ran): string => {
  const said = (stderr.trim() || stdout.trim()).split("\n").slice(-LAST_LINES);
  return said.join("") === "" ? `  it ended with ${exitCode} and did not say why` : said.map((line) => `  ${line}`).join("\n");
};

/** What a program printed, or a refusal when it failed. `what` is what it was run for, such as "Building the page". */
export const answerOf = (what: string, ran: Ran): Effect.Effect<string, CommandFailure> =>
  ran.exitCode === 0 ? Effect.succeed(ran.stdout) : Effect.fail(refuse(`${what} failed:\n${lastWords(ran)}`));

/** Runs a program that has to work. */
export const mustRun = (machine: Machine, what: string, program: string, args: ReadonlyArray<string>, options?: RunOptions): Running<string, CommandFailure> =>
  machine.run(program, args, options).pipe(Effect.flatMap((ran) => answerOf(what, ran)));
