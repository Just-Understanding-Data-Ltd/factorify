import { Schema } from "effect";
import { CostsSchema, EconomicsSchema } from "@domains/spend/api";
import { CalendarDaySchema } from "../../platform/calendar";
import { contract, QueryText } from "../../platform/contract";

const Day = (description: string) => Schema.optional(CalendarDaySchema).annotate({ description });

export const getEconomics = contract({
  id: "economics.get",
  summary: "Read what the work of a factory cost, split into making, rework, scrap and stopped runs, and what one good unit of it did.",
  details:
    "Amounts are whole millicents, of which 100,000 make a dollar. `billed` is what was paid, and `listPrice` what the same work comes to at the providers' own prices, whoever paid: never add the two. `machine` has no rate yet. Null means that nobody knows, not that it was free, and `unpriced` counts the `tries` of a step whose cost an amount leaves out for that reason. " +
    "`making` is the work that counts in runs that passed, `rework` what was done again in them, `scrap` the runs that failed, were rejected or were called bad afterwards, and `stopped` those that somebody called off. `total` is these four, and `open` the runs that have not ended. " +
    "`perUnit` divides the four by what was made, and `units` says who approved that: `notJudgedYet` passed, and nobody has looked at it. Both are null while the factory does not say in `unit` what one good run makes. " +
    "A run counts on the day it started, together with every run that it started. `own` has each run by itself: add that up over factories. `spentMillicents` is what was paid on those days, whichever run it was for.",
  auth: "tailscale-operator",
  http: { method: "GET", path: "/v1/factories/:factoryId/economics" },
  input: Schema.Struct({
    armId: QueryText("Only runs made with this arm, by its id or its slug."),
    from: Day("The first day on which the runs started, such as 2026-12-01. By default the day of the first run."),
    to: Day("The last of these days. By default today."),
    timeZone: QueryText("Where the days begin and end, such as Europe/London. By default UTC."),
    factoryId: Schema.String,
  }),
  output: Schema.Struct({
    factoryId: Schema.String,
    /** What one good run makes, in the factory's own words. */
    unit: Schema.NullOr(Schema.String),
    ...EconomicsSchema.fields,
    /** The same for each arm that these runs were made with, the one of the most good runs first. */
    arms: Schema.Array(Schema.Struct({ armId: Schema.String, ...EconomicsSchema.fields })),
    /** Each run of the factory by itself, also one that another run of it started. */
    own: CostsSchema,
    spentMillicents: Schema.Finite,
  }),
});

export const contracts = [getEconomics] as const;
