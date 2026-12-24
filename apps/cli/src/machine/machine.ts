/**
 * This machine, as the commands that install and update Factorify see it. Every program outside, such as
 * git, pnpm, launchctl or ssh, is run through `run`, so a test that puts another machine in its place
 * touches nothing of the real one.
 */
import { homedir, hostname } from "node:os";
import { resolve } from "node:path";
import { lineReader } from "@factorify/provider-core";
import { runProcess } from "@factorify/worker";
import { type Duration, Effect } from "effect";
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
  readonly run: (program: string, args: ReadonlyArray<string>, options?: RunOptions) => Effect.Effect<Ran>;
}

/** The lines of an output, each handed on as it comes. */
const makeOutput = (onLine: RunOptions["onLine"]) => {
  const lines: Array<string> = [];
  const { push, end } = lineReader((line) => {
    lines.push(line);
    onLine?.(line);
  });
  const text = () => {
    end();
    return lines.join("\n");
  };
  return { push, text };
};

export const runProgram: Machine["run"] = (program, args, { cwd = process.cwd(), env, onLine } = {}) =>
  Effect.suspend(() => {
    const [stdout, stderr] = [makeOutput(onLine), makeOutput(onLine)];
    return runProcess({ process: { bin: program, args, env: { ...process.env, ...env } }, cwd, onStdout: stdout.push, onStderr: stderr.push }).pipe(
      Effect.map((end) => {
        if (typeof end?.exitCode === "number") return { exitCode: end.exitCode, stdout: stdout.text(), stderr: stderr.text() };
        const why = end?.stderr ?? "";
        return { exitCode: 127, stdout: "", stderr: `${program}: ${why.endsWith("ENOENT") ? "command not found" : why}` };
      }),
    );
  });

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

/** How much of what a program printed is shown. */
export const LAST_LINES = 15;

/** The end of what a program printed. */
export const endOf = (text: string): string => text.trimEnd().split("\n").slice(-LAST_LINES).map((line) => `  ${line}`).join("\n");

/** The end of what a program said, for a refusal. */
export const lastWords = ({ exitCode, stdout, stderr }: Ran): string => {
  const said = stderr.trim() || stdout.trim();
  return said === "" ? `  it ended with ${exitCode} and did not say why` : endOf(said);
};

/** What a program printed, or a refusal when it failed. `what` is what it was run for, such as "Building the page". */
export const answerOf = (what: string, ran: Ran): Effect.Effect<string, CommandFailure> =>
  ran.exitCode === 0 ? Effect.succeed(ran.stdout) : Effect.fail(refuse(`${what} failed:\n${lastWords(ran)}`));

/** Runs a program that has to work. */
export const mustRun = (machine: Machine, what: string, program: string, args: ReadonlyArray<string>, options?: RunOptions): Effect.Effect<string, CommandFailure> =>
  machine.run(program, args, options).pipe(Effect.flatMap((ran) => answerOf(what, ran)));
