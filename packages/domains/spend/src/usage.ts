/** What the steps of runs used, whoever paid for it. The ledger beside it holds only what was paid. */
import type { ControlPlaneSqlite } from "@factorify/runtime";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { stepUsage } from "./schema";

/** The table of `stepUsage`, for the database to be made with. */
export const STEP_USAGE_DDL = `
CREATE TABLE IF NOT EXISTS step_usage (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  step TEXT NOT NULL,
  factory_id TEXT NOT NULL,
  queue_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT,
  auth_mode TEXT NOT NULL,
  ok INTEGER NOT NULL,
  list_price_millicents INTEGER,
  input_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  output_tokens INTEGER,
  duration_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_step_usage_run ON step_usage(run_id);
CREATE INDEX IF NOT EXISTS idx_step_usage_created ON step_usage(created_at);
`;

/** One answer of an agent, or one program that did not say what it paid, as its worker tells it. */
interface Usage {
  readonly providerId: string;
  readonly model?: string | undefined;
  readonly authMode: (typeof stepUsage.$inferSelect)["auth_mode"];
  readonly ok: boolean;
  readonly listPriceMillicents?: number | undefined;
  readonly tokens?: { readonly input: number; readonly cacheRead: number; readonly cacheWrite: number; readonly output: number } | undefined;
  readonly durationMs: number;
}

/**
 * Keep what one attempt's step used, in the order the worker tells it. A place in that order is taken once, so a repeated
 * or late report changes nothing. Joins the caller's transaction.
 */
export const recordStepUsage = (
  db: ControlPlaneSqlite,
  { runId, attempt, step, factory_id, queue_id }: { readonly runId: string; readonly attempt: number; readonly step: string; readonly factory_id: string; readonly queue_id: string },
  usage: ReadonlyArray<Usage>,
  at: string,
): void => {
  if (usage.length === 0) return;
  const rows = usage.map(({ providerId, model, authMode, ok, listPriceMillicents, tokens, durationMs }, index) => ({
    id: `use_${runId}_a${attempt}_${step}_${index + 1}`,
    run_id: runId,
    attempt,
    step,
    factory_id,
    queue_id,
    provider_id: providerId,
    model: model ?? null,
    auth_mode: authMode,
    ok,
    list_price_millicents: listPriceMillicents ?? null,
    input_tokens: tokens?.input ?? null,
    cache_read_tokens: tokens?.cacheRead ?? null,
    cache_write_tokens: tokens?.cacheWrite ?? null,
    output_tokens: tokens?.output ?? null,
    duration_ms: durationMs,
    created_at: at,
  }));
  db.insert(stepUsage).values(rows).onConflictDoNothing().run();
};

/** What each step of these runs used, a row for each answer. */
export const usageOfRuns = (db: ControlPlaneSqlite, runIds: ReadonlyArray<string>) =>
  db
    .select({
      runId: stepUsage.run_id,
      attempt: stepUsage.attempt,
      step: stepUsage.step,
      authMode: stepUsage.auth_mode,
      listPriceMillicents: stepUsage.list_price_millicents,
    })
    .from(stepUsage)
    .where(inArray(stepUsage.run_id, [...runIds]))
    .all();

/** What a cap counts: one run, or everything since then, in one queue when it is that queue's. */
export type Counted = { readonly runId: string } | { readonly since: string; readonly queueId?: string };

/**
 * The providers that a key has paid for an answer, and that named no price for any. An answer that was cut short says
 * nothing about its provider, for most name the price at the end.
 */
export const unpricedProviders = (db: ControlPlaneSqlite, counted: Counted): ReadonlyArray<string> => {
  const within =
    "runId" in counted
      ? eq(stepUsage.run_id, counted.runId)
      : and(gte(stepUsage.created_at, counted.since), counted.queueId === undefined ? undefined : eq(stepUsage.queue_id, counted.queueId));
  return db
    .select({ providerId: stepUsage.provider_id })
    .from(stepUsage)
    .where(and(eq(stepUsage.auth_mode, "api_key"), within))
    .groupBy(stepUsage.provider_id)
    .having(sql`COUNT(${stepUsage.list_price_millicents}) = 0 AND MAX(${stepUsage.ok}) = 1`)
    .all()
    .map(({ providerId }) => providerId);
};
