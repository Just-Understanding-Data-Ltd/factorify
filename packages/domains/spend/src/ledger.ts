/** The ledger of what paid calls cost, and of what those under a subscription would have. */
import { and, desc, eq, gte, lt, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import { attempt, type ControlPlaneSqlite, utcDayStart } from "@factorify/runtime";
import { spendEntries } from "./schema";

/** Over no entries a plain SUM is null. */
const total = sql`COALESCE(SUM(${spendEntries.millicents}), 0)`.mapWith(Number);

export const makeSpendLedger = (db: ControlPlaneSqlite) => {
  const billed = (also?: SQL) =>
    attempt("get", () => db.select({ total }).from(spendEntries).where(and(eq(spendEntries.cost_kind, "billed"), also)).get()?.total ?? 0);

  return {
    /** What was billed from one instant until another, which is left out. */
    billedBetween: (from: string, until: string) => billed(and(gte(spendEntries.created_at, from), lt(spendEntries.created_at, until))),

    /** What was billed since the UTC day of `now` began and in all, and what each provider cost, billed or not, the most first. */
    summary: (now: Date) =>
      Effect.all({
        dailyUtcMillicents: billed(gte(spendEntries.created_at, utcDayStart(now))),
        totalMillicents: billed(),
        byProvider: attempt("all", () =>
          db
            .select({ provider_id: spendEntries.provider_id, cost_kind: spendEntries.cost_kind, total_millicents: total })
            .from(spendEntries)
            .groupBy(spendEntries.provider_id, spendEntries.cost_kind)
            .orderBy(desc(total))
            .all(),
        ),
      }),
  };
};

export type SpendLedger = ReturnType<typeof makeSpendLedger>;
