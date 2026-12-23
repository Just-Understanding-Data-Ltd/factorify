import type { Html } from "effect/ui/html";
import { Schema } from "effect";
import type { FactoryEventRow } from "@wb/domain/types";
import { parseJsonSafe } from "@wb/lib/format";

const PayloadSchema = Schema.Struct({ insteadOf: Schema.String });

/** Says where a run went another way than before, because its workflow was changed. Nothing for a run that did not. */
export const RunDivergedNotice = <Msg>(h: Html.H<Msg>, events: ReadonlyArray<FactoryEventRow>) => {
  // Newest first, and everything after the first is a consequence of it.
  const first = events.filter((event) => event.event_type === "replay_diverged").at(-1);
  if (!first) return null;
  const { insteadOf } = parseJsonSafe(PayloadSchema, first.payload_json, { insteadOf: "" });
  return h.div
    .attrs({ "data-run-diverged": "true", role: "status" })
    .class("rounded-lg border border-amber-500/35 bg-amber-950/15 px-3 py-2 text-xs text-foreground")
    .children(
      `The workflow was changed while this run was under way: it started "${first.stage_id}" and did not ask for "${insteadOf}", which had finished. That work may have been done twice.`,
    );
};
