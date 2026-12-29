/**
 * Asking what a picture, a video or a sound on this machine is, from a step or from anywhere else that can run a program.
 * It needs ffprobe, so only a step that names it among its `needs` should ask.
 */
import { resolve } from "node:path";
import { type MediaProbe, type MediaProbeRequest, type MediaUnreadable, probeMediaWith, ProgramFailed, type RunProgram } from "@factorify/media-core/probe";
import { Effect } from "effect";
import type { StepError, StepTools } from "./journal";
import { StepContext } from "./runtime";

export {
  AspectRatio,
  classifyAspectRatio,
  MediaProbe,
  MediaProbeRequest,
  MediaUnreadable,
  ProbedPicture,
  ProbedSound,
  probeMediaWith,
  ProgramFailed,
  type ProgramRun,
  type RunProgram,
} from "@factorify/media-core/probe";

const REASON: Readonly<Record<string, ProgramFailed["reason"]>> = { command_not_started: "not_started", command_timeout: "timed_out", command_hung: "timed_out" };

/** The step's own way of running a program. Only what the program itself did wrong is the probe's to explain: a lost lease stays what it is. */
const byCommand =
  (runCommand: StepTools["runCommand"]): RunProgram<StepError> =>
  ({ command, timeoutSec }) =>
    Effect.catchIf(
      runCommand({ command, timeoutSec }),
      ({ signature }) => signature in REASON || signature.startsWith("command_exit_"),
      ({ signature, message }) => Effect.fail(new ProgramFailed({ reason: REASON[signature] ?? "failed", message })),
    );

/**
 * What a file is, asked from a step: its kind, its picture and its sound apart, and its length as the file says it.
 * A path that is not whole is one in the run's folder. ffprobe is run as `command` runs a program, so it ends with the
 * step and within the step's time. It fails with `MediaUnreadable`, which says why, when nothing can be learnt.
 */
export const probeMedia = (request: MediaProbeRequest): Effect.Effect<MediaProbe, MediaUnreadable | StepError, StepContext> =>
  StepContext.use(({ tools }) => probeMediaWith(byCommand(tools.runCommand))({ ...request, path: resolve(tools.folder, request.path) }));
