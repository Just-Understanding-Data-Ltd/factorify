/** `factorify cancel <run>`. */
import { controlPlaneContracts as cp } from "@factorify/application/control-plane/catalog";
import { Effect, Schema } from "effect";
import { type Command, printed, refuse } from "./command";
import { findRun, isOver, nameOf } from "./runs";

const Cancelled = Schema.Struct({ status: Schema.Literals(["cancelled", "cancel_requested"]) });

export const cancel: Command = {
  usage: [
    "Usage: factorify cancel <run> [--note <why>] [--json]",
    "",
    "Ends a run: at once, or when a worker holds it once its step has stopped.",
    "",
    "  <run>  A run's id, or the beginning of one",
  ],
  takes: { words: [1, 1], values: ["note"], switches: ["json"] },
  run: Effect.fnUntraced(function* ({ words: [typed = ""], values, switches }, { plane }) {
    const { run, findings } = (yield* findRun(plane, typed)).value;
    if (isOver(run)) return yield* refuse(`${nameOf(run)} is over already. ${findings.map(({ text }) => text).join(" ")}`);
    const reason = values.get("note");
    const { text, value } = yield* plane.askAs(cp.runs.cancelRun, { runId: run.id, ...(reason === undefined ? {} : { reason }) }, Cancelled);
    if (switches.has("json")) return printed(text);
    const name = `"${run.title}" (${run.id})`;
    return printed(value.status === "cancelled" ? `Cancelled ${name}.` : `Asked to cancel ${name}. It ends once its step has stopped.`);
  }),
};
