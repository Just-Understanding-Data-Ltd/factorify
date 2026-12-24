/** What the commands for a person have in common: how one is described, run and answered. */
import { NodeFileSystem } from "@effect/platform-node";
import { Data, Effect, type FileSystem } from "effect";
import type { ControlPlane } from "../control-plane";
import { type CommandLine, readCommandLine, type Takes } from "../flags";
import type { Machine } from "../machine/machine";

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Why a command did not do what it was asked, in words. */
export class CommandFailure extends Data.TaggedError("CommandFailure")<{
  readonly message: string;
  /** 1 when it was tried and did not work, 2 when the command line is wrong and nothing was tried. */
  readonly exitCode: 1 | 2;
  /** What the control plane calls it, such as `not_found`. */
  readonly code?: string | undefined;
}> {}

export const refuse = (message: string, code?: string): CommandFailure => new CommandFailure({ message, exitCode: 1, code });
export const misuse = (message: string): CommandFailure => new CommandFailure({ message, exitCode: 2 });

export interface CommandContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly plane: ControlPlane;
  readonly machine: Machine;
  /** Where a command that takes a while says how far it is. */
  readonly print: (line: string) => void;
}

export interface Command {
  readonly usage: ReadonlyArray<string>;
  readonly takes: Takes;
  /** What `--help` says after these arguments, when that is more than the usage. */
  readonly helpOn?: (args: ReadonlyArray<string>) => string | undefined;
  /** What it answers when it is stopped. By default nothing, with the exit code 130 of a program that Ctrl-C ended. */
  readonly stopped?: CommandResult;
  readonly run: (line: CommandLine, context: CommandContext) => Effect.Effect<CommandResult, CommandFailure, FileSystem.FileSystem>;
}

/** The command did what it was asked. */
export const printed = (stdout: string, exitCode = 0): CommandResult => ({ exitCode, stdout: `${stdout}\n`, stderr: "" });

export const isHelp = (arg: string | undefined): boolean => arg === "--help" || arg === "-h";

/** Carry a command out. `stop` ends one that would go on, as Ctrl-C does. */
export const runCommand = (
  command: Command,
  args: ReadonlyArray<string>,
  context: CommandContext & { readonly stop?: AbortSignal | undefined },
): Promise<CommandResult> => {
  const usage = command.usage.join("\n");
  if (args.some(isHelp)) return Promise.resolve(printed(command.helpOn?.(args) ?? usage));
  const read = readCommandLine(args, command.takes);
  if (!read.ok) return Promise.resolve({ exitCode: 2, stdout: "", stderr: `${read.message}\n${usage}\n` });
  const { stop } = context;
  const stopped = Effect.callback<CommandResult>((resume) => {
    const answer = () => resume(Effect.succeed(command.stopped ?? { exitCode: 130, stdout: "", stderr: "" }));
    if (stop?.aborted) answer();
    else stop?.addEventListener("abort", answer, { once: true });
  });
  return Effect.runPromise(
    command.run(read.line, context).pipe(
      Effect.catch(({ message, exitCode }) => Effect.succeed<CommandResult>({ exitCode, stdout: "", stderr: `${message}\n${exitCode === 2 ? `${usage}\n` : ""}` })),
      Effect.raceFirst(stopped),
      Effect.provide(NodeFileSystem.layer),
    ),
  );
};
