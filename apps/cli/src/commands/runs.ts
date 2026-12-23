/** Runs, as a person names them and as a command speaks of them. */
import { type AnswerOf, controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { BUILT_IN_FACTORIES, isTerminalRunStatus, type RunDiagnosis } from "@factorify/application/control-plane/schemas";
import { Effect, Option } from "effect";
import type { ControlPlane } from "../control-plane";
import { refuse } from "./command";

type Run = RunDiagnosis["run"];

/** How many runs a refusal names. */
const SHOWN = 5;

/** The one run with this id, or whose id begins with it, and where it is. */
export const findRun = Effect.fnUntraced(function* (plane: ControlPlane, typed: string) {
  const diagnose = (runId: string) => plane.ask(cp.runs.diagnoseRun, { runId });
  const whole = yield* diagnose(typed).pipe(
    Effect.map(Option.some),
    Effect.catchIf(({ code }) => code === "not_found", () => Effect.succeedNone),
  );
  if (Option.isSome(whole)) return whole.value;
  const found: Array<AnswerOf<typeof cp.runTelemetry.listRuns>["runs"][number]> = [];
  // A list that names no factory leaves the runs of Factorify's own out.
  for (const where of [{}, ...BUILT_IN_FACTORIES.map((factoryId) => ({ factoryId }))]) {
    let cursor: string | null | undefined;
    while (cursor !== null && found.length <= SHOWN) {
      const { value } = yield* plane.ask(cp.runTelemetry.listRuns, { ...where, search: typed, limit: "200", ...(cursor ? { cursor } : {}) });
      // The search looks at titles and steps too.
      found.push(...value.runs.filter(({ id }) => id.startsWith(typed)));
      cursor = value.nextCursor;
    }
  }
  const [run, ...others] = found;
  if (run === undefined) return yield* refuse(`No run's id is or begins with "${typed}".`);
  if (others.length === 0) return yield* diagnose(run.id);
  const some = found.slice(0, SHOWN).map(({ id, title, status }) => `  ${id}  "${title}"  ${status}`);
  return yield* refuse([`Several runs begin with "${typed}". Type more of one of these:`, ...some, ...(found.length > SHOWN ? ["  and more"] : [])].join("\n"));
});

const DOING: Readonly<Record<string, string>> = {
  queued: "It is queued",
  running: "It is running",
  sleeping: "It sleeps",
  paused: "It is paused",
  "waiting-human-review": "It waits for a person",
};

export const isOver = ({ status }: Pick<Run, "status">): boolean => isTerminalRunStatus(status);

/** What an open run is doing, as a sentence. */
export const doing = ({ status, step }: Pick<Run, "status" | "step">): string => `${DOING[status] ?? `It is ${status}`}${step === "" ? "" : `, at "${step}"`}.`;

export const nameOf = ({ id, title }: Pick<Run, "id" | "title">): string => `"${title}" (${id})`;
