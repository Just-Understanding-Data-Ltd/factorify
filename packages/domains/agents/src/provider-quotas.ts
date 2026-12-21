/**
 * Provider quotas on the control-plane SQLite database: how much of each subscription provider's
 * weekly allowance is left, as last reported, which bandit selection paces against.
 */
import { asc, eq } from "drizzle-orm";
import { Data, Effect } from "effect";
import { nextWeeklyResetMs } from "@tx-agent-kit/bandit-arms";
import { describeSqliteFailure, type ControlPlaneSqlite } from "@tx-agent-kit/runtime";
import { providerQuotas } from "./schema.control-plane";

export type ProviderQuota = typeof providerQuotas.$inferSelect;

/** A provider's reported quota. A field left out keeps its stored value. */
export interface ProviderQuotaInput {
  readonly providerId: string;
  readonly weeklyRemainingPct: number;
  readonly windowRemainingPct?: number | undefined;
  /** Omitted: keep the stored reset time (a new provider gets now + 7 days). */
  readonly weeklyResetAt?: string | undefined;
  readonly reserveFloorPct?: number | undefined;
}

export class ProviderQuotaError extends Data.TaggedError("ProviderQuotaError")<{
  readonly code: "conflict" | "db_error";
  readonly message: string;
}> {}

const WEEK_MS = 7 * 86_400_000;

const DEFAULT_RESERVE_FLOOR_PCT = 5;

const attempt = <A>(op: string, body: () => A): Effect.Effect<A, ProviderQuotaError> =>
  Effect.try({
    try: body,
    catch: (err) => new ProviderQuotaError(describeSqliteFailure(op, err instanceof Error ? err : String(err))),
  });

/** The provider quota service on the control-plane database. */
export const makeProviderQuotas = (db: ControlPlaneSqlite) => ({
  list: (): Effect.Effect<ReadonlyArray<ProviderQuota>, ProviderQuotaError> =>
    attempt("all", () => db.select().from(providerQuotas).orderBy(asc(providerQuotas.provider_id)).all()),

  /**
   * Record a provider's quota under its trimmed, lower-cased id. A kept reset time that has passed
   * moves on to the next weekly reset, so a quick "weekly remaining" update never wipes the reset
   * time, window or floor.
   */
  upsert: (input: ProviderQuotaInput): Effect.Effect<ProviderQuota, ProviderQuotaError> =>
    attempt("tx", () =>
      db.transaction(
        (tx) => {
          const now = Date.now();
          const providerId = input.providerId.trim().toLowerCase();
          const existing = tx.select().from(providerQuotas).where(eq(providerQuotas.provider_id, providerId)).get();
          const storedResetMs = existing ? Date.parse(existing.weekly_reset_at) : Number.NaN;
          const keptResetAt =
            Number.isFinite(storedResetMs) && storedResetMs <= now
              ? new Date(nextWeeklyResetMs(storedResetMs, now)).toISOString()
              : existing?.weekly_reset_at;
          const row = {
            weekly_remaining_pct: input.weeklyRemainingPct,
            window_remaining_pct: input.windowRemainingPct ?? existing?.window_remaining_pct ?? null,
            weekly_reset_at: input.weeklyResetAt ?? keptResetAt ?? new Date(now + WEEK_MS).toISOString(),
            reserve_floor_pct: input.reserveFloorPct ?? existing?.reserve_floor_pct ?? DEFAULT_RESERVE_FLOOR_PCT,
            updated_at: new Date(now).toISOString(),
          };
          return tx
            .insert(providerQuotas)
            .values({ provider_id: providerId, ...row })
            .onConflictDoUpdate({ target: providerQuotas.provider_id, set: row })
            .returning()
            .get();
        },
        { behavior: "immediate" },
      ),
    ),
});

export type ProviderQuotas = ReturnType<typeof makeProviderQuotas>;
