import { Schema } from "effect";
import { CostsSchema, EconomicsSchema } from "@domains/spend/api";
import { CalendarDaySchema } from "../../platform/calendar";
import { contract, QueryText, QueryWorkspace } from "../../platform/contract";

const Day = (description: string) => Schema.optional(CalendarDaySchema).annotate({ description });

export const getEconomics = contract({
  id: "economics.get",
  summary: "Read what the work of a factory cost, split into making, rework, scrap and stopped runs, and what one good unit of it did.",
  details:
    "Amounts are whole millicents, of which 100,000 make a dollar. Null means that nobody knows, not that it was free. A run counts on the day it started, whatever it cost or came to since, and together with every run that it started. " +
    "What passed and has not been looked at yet counts as made, and `units` tells it apart from what somebody approved. " +
    "With `workspaceId`, only the runs of that workspace are asked about, and `spentMillicents` is what was paid for them. A run that one of them started counts with it, as always.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/factories/:factoryId/economics" },
  input: Schema.Struct({
    armId: QueryText("Only runs made with this arm, by its id or its slug."),
    from: Day("The first day on which the runs started, such as 2026-12-01. By default the day of the first run."),
    to: Day("The last of these days. By default today."),
    timeZone: QueryText("Where the days begin and end, such as Europe/London. By default UTC."),
    workspaceId: QueryWorkspace,
    factoryId: Schema.String,
  }),
  output: Schema.Struct({
    factoryId: Schema.String,
    unit: Schema.NullOr(Schema.String).annotate({ description: "What one good run makes, in the words of the factory's code. Null when that does not say." }),
    ...EconomicsSchema.fields,
    arms: Schema.Array(Schema.Struct({ armId: Schema.String, ...EconomicsSchema.fields })).annotate({
      description: "The same for each arm that these runs were made with, the one of the most good runs first.",
    }),
    own: CostsSchema.annotate({ description: "Each run of the factory by itself, without the runs that it started. To know what several factories cost, add these up." }),
    spentMillicents: Schema.Finite.annotate({ description: "What was paid on those days, whichever run it was for." }),
  }),
});

export const contracts = [getEconomics] as const;
