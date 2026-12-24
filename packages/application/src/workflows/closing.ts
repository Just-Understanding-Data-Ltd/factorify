/** When a run ended and who ended it, from the event that it closed with. */
import { CLOSING_EVENTS, type FactoryRunRow } from "@domains/factory-runs";
import { Effect, Option, Schema } from "effect";
import type { ControlPlaneDeps } from "../platform/use-case";
import { endedBy } from "../platform/words";

const Said = Schema.optional(Schema.NullOr(Schema.String));
const decodeReason = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ reason: Said, requestedBy: Said, requestReason: Said })));

export const closingOf = (deps: Pick<ControlPlaneDeps, "instrumentation">, run: Pick<FactoryRunRow, "id" | "status" | "updated_at">) =>
  Effect.map(deps.instrumentation.listEventsKeyset({ runId: run.id, eventTypes: CLOSING_EVENTS[run.status] ?? [], limit: 1 }), ({ events: [closed] }) => {
    const actor = closed?.actor ?? "somebody";
    return { at: closed?.occurred_at ?? run.updated_at, actor, ...endedBy(actor, Option.getOrElse(decodeReason(closed?.payload_json), () => ({}))) };
  });
