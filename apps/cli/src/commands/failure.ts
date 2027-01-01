/** Why a CLI command refused or misused its input. Leaf module shared by command, control-plane and machine. */
import { Data } from "effect";

/** Why a command did not do what it was asked, in words. */
export class CommandFailure extends Data.TaggedError("CommandFailure")<{
  readonly message: string;
  /** 1 when it was tried and did not work, 2 when the command line is wrong and nothing was tried. */
  readonly exitCode: 1 | 2;
  /** What the control plane calls it, such as `not_found`. */
  readonly code?: string | undefined;
}> {}

export const refuse = (message: string, code?: string): CommandFailure =>
  new CommandFailure({ message, exitCode: 1, code });

export const misuse = (message: string): CommandFailure =>
  new CommandFailure({ message, exitCode: 2 });
