/** Runs, as a person names them and as a command speaks of them. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { isTerminalRunStatus, type RunDiagnosis, RunDiagnosisSchema } from "@factorify/application/control-plane/schemas";
import { Effect, Option, Schema } from "effect";
import type { ControlPlane } from "../control-plane";
import { refuse } from "./command";

type Run = RunDiagnosis["run"];

/** How many runs a refusal names. */
const SHOWN = 5;

const RunsPage = Schema.Struct({
  runs: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, status: Schema.String })),
  nextCursor: Schema.NullOr(Schema.String),
});

/** The one run with this id, or whose id begins with it, and where it is. */
export const findRun = Effect.fnUntraced(function* (plane: ControlPlane, typed: string) {
  const diagnose = (runId: string) => plane.askAs(cp.runs.diagnoseRun, { runId }, RunDiagnosisSchema);
  const whole = yield* diagnose(typed).pipe(
    Effect.map(Option.some),
    Effect.catchIf(({ code }) => code === "not_found", () => Effect.succeedNone),
  );
  if (Option.isSome(whole)) return whole.value;
  const found: Array<typeof RunsPage.Type["runs"][number]> = [];
  let cursor: string | null | undefined;
  while (cursor !== null && found.length <= SHOWN) {
    const { value } = yield* plane.askAs(cp.runTelemetry.listRuns, { search: typed, limit: "200", ...(cursor ? { cursor } : {}) }, RunsPage);
    // The search looks at titles and steps too.
    found.push(...value.runs.filter(({ id }) => id.startsWith(typed)));
    cursor = value.nextCursor;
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

export const nameOf = ({ id, title }: Pick<Run, "id" | "title">): string => `${id} "${title}"`;
